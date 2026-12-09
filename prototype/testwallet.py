"""Windows testnet wallet. Atomically reserve each LMS leaf before signing."""
import json
import os
from pathlib import Path
import sqlite3
import sys
import win32crypt
import hashlib
import hmac
import re
from leaf_authority import remote
from portable_backup import address, read_backup, write_backup

root = Path(__file__).resolve().parent
sys.path.insert(0, str(root.parent / "tools-lib"))
from pyhsslms import LmsPrivateKey, lmots_sha256_n32_w2
from succession import certificate, child_seed
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

store = Path(os.environ.get("AE_WALLET_DIR", root / ".testwallet")).resolve()
store.mkdir(parents=True, exist_ok=True)
if sys.argv[1]=="lock-wallet":
    # A separate SQLite connection follows the parent CLI's pipe lifetime. An
    # abrupt parent exit closes stdin and releases the lock without stale files.
    with sqlite3.connect(store/"operations-lock.db",timeout=0) as lock:
        lock.execute("BEGIN IMMEDIATE")
        print("locked",flush=True)
        sys.stdin.buffer.read()
    raise SystemExit
db = sqlite3.connect(store / "wallet.db", isolation_level=None)
db.execute("CREATE TABLE IF NOT EXISTS keys(name TEXT PRIMARY KEY, secret BLOB, leaf INTEGER)")
db.execute("CREATE TABLE IF NOT EXISTS managed(name TEXT PRIMARY KEY)")
db.execute("CREATE TABLE IF NOT EXISTS remote_keys(name TEXT PRIMARY KEY, owner TEXT, authority TEXT)")
db.execute("CREATE TABLE IF NOT EXISTS v2_keys(name TEXT PRIMARY KEY, owner TEXT NOT NULL)")
db.execute("CREATE TABLE IF NOT EXISTS v2_bindings(name TEXT PRIMARY KEY, tag BLOB NOT NULL)")
journal = root / ".leaf-journal.db" if store == (root / ".testwallet").resolve() else store / "local-leaves.db"
db.execute("ATTACH DATABASE ? AS journal", (str(journal),))
db.execute("CREATE TABLE IF NOT EXISTS journal.leaves(id TEXT PRIMARY KEY, next INTEGER)")
command, name = sys.argv[1:3]
def owner_secret():
    row = db.execute("SELECT secret FROM keys WHERE name='owner'").fetchone()
    return win32crypt.CryptUnprotectData(row[0],None,None,None,1)[1]

def binding_tag(secret, owner, name):
    return hmac.digest(secret,b"AE-LMS/v2/original-context/"+owner.encode()+b"/"+name.encode(),"sha256")

def sealed(secret, owner, name):
    stamp=db.execute("SELECT tag FROM v2_bindings WHERE name=?",(name,)).fetchone()
    return bool(stamp and hmac.compare_digest(stamp[0],binding_tag(secret,owner,name)))


v2 = db.execute("SELECT owner FROM v2_keys WHERE name=?", (name,)).fetchone()
if command in ("portable-export", "portable-import"):
    file = Path(sys.argv[3]).resolve()
    if command == "portable-export":
        bound = db.execute("SELECT owner,authority FROM remote_keys WHERE name=?", (name,)).fetchone()
        if not bound or bound != (os.environ.get("AE_LEAF_OWNER"),os.environ.get("AE_LEAF_AUTHORITY")):
            raise SystemExit("The new LMS key must be pinned to your independent allocator.")
        data = {}
        for key_name in ("owner","relay",name):
            row = db.execute("SELECT secret FROM keys WHERE name=?", (key_name,)).fetchone()
            if row is None:
                raise SystemExit("Missing wallet key: "+key_name)
            data[key_name] = win32crypt.CryptUnprotectData(row[0],None,None,None,1)[1].hex()
        payload = dict(network="ae_uat",owner=bound[0],authority=bound[1],lms=name,keys=data)
        if v2:
            payload["policy"] = 2
            if sealed(bytes.fromhex(data[name]),bound[0],name):
                payload["binding"] = binding_tag(bytes.fromhex(data[name]),bound[0],name).hex()
        if file.exists():
            if read_backup(file) != payload:
                raise SystemExit("Existing portable backup does not match the staged wallet.")
        else:
            write_backup(file,payload)
        verified = read_backup(file)
        if verified != payload:
            raise SystemExit("Encrypted backup differs after verification.")
        raw = bytes.fromhex(verified["keys"][name])
        key = LmsPrivateKey(lmots_type=lmots_sha256_n32_w2,SEED=raw[:32],I=raw[32:])
        print(json.dumps(dict(ident=key.I.hex(),root=key.pub.hex())))
        raise SystemExit
    owner, expected_ident, expected_root = sys.argv[4:7]
    payload = read_backup(file)
    authority = os.environ.get("AE_LEAF_AUTHORITY")
    if (payload["network"],payload["owner"],payload["authority"],payload["lms"]) != ("ae_uat",owner,authority,name):
        raise SystemExit("Backup network, GA, allocator or epoch differs from current policy.")
    if set(payload["keys"]) != {"owner","relay",name}:
        raise SystemExit("Unexpected backup key set.")
    data = {key_name:bytes.fromhex(raw) for key_name,raw in payload["keys"].items()}
    if address(data["owner"]) != owner or len(data["relay"]) != 32 or len(data[name]) != 48:
        raise SystemExit("Backup account or key format mismatch.")
    raw = data[name]
    key = LmsPrivateKey(lmots_type=lmots_sha256_n32_w2,SEED=raw[:32],I=raw[32:])
    if (key.I.hex(),key.pub.hex()) != (expected_ident,expected_root):
        raise SystemExit("The recovered LMS public key differs from the current on-chain root.")
    public_id = hashlib.sha256(key.I+key.pub).hexdigest()
    is_v2 = payload.get("policy") == 2
    if len(sys.argv) > 7 and str(payload.get("policy",1)) != sys.argv[7]:
        raise SystemExit("Backup policy version mismatch")
    leaf = remote("status",owner,public_id,secret=raw if is_v2 else None)
    if type(leaf) is not int or not 0 <= leaf <= 32:
        raise SystemExit("Invalid remote signing index.")
    db.execute("BEGIN IMMEDIATE")
    if db.execute("SELECT 1 FROM keys LIMIT 1").fetchone():
        raise SystemExit("Portable recovery requires an empty wallet directory.")
    for key_name, raw in data.items():
        blob = win32crypt.CryptProtectData(raw, "ae_uat test key", None, None, None, 1)
        db.execute("INSERT INTO keys VALUES (?,?,?)",(key_name,blob,leaf if key_name == name else 0))
    db.execute("INSERT INTO journal.leaves VALUES (?,?)",(hashlib.sha256(data[name]).hexdigest(),leaf))
    db.execute("INSERT INTO managed VALUES (?)",(name,))
    db.execute("INSERT INTO remote_keys VALUES (?,?,?)",(name,owner,authority))
    if is_v2:
        db.execute("INSERT INTO v2_keys VALUES (?,?)",(name,owner))
        if "binding" in payload:
            stamp=bytes.fromhex(payload["binding"])
            if not hmac.compare_digest(stamp,binding_tag(data[name],owner,name)):
                raise SystemExit("Invalid original v2 root context")
            db.execute("INSERT INTO v2_bindings VALUES (?,?)",(name,stamp))
    db.commit()
    print("Portable recovery verified the active on-chain LMS root and independent signing index.")
    raise SystemExit
if command in ("backup", "recover"):
    filename = Path(name).resolve()
    if filename in ((store / "wallet.db").resolve(), journal.resolve()):
        raise SystemExit("Choose a separate backup file.")
    if command == "backup":
        if db.execute("SELECT 1 FROM remote_keys LIMIT 1").fetchone():
            raise SystemExit("Use a portable export for independently managed keys.")
        with filename.open("xb"):
            pass
        with sqlite3.connect(filename) as backup:
            db.backup(backup, name="main")
        print("Backed up the encrypted keys database.")
        raise SystemExit
    with sqlite3.connect(filename.as_uri()+"?mode=ro", uri=True) as backup:
        if backup.execute("SELECT 1 FROM sqlite_master WHERE name='remote_keys'").fetchone() and (
            backup.execute("SELECT 1 FROM remote_keys LIMIT 1").fetchone()
        ):
            raise SystemExit("Use portable recovery for independently managed keys.")
        rows = backup.execute("SELECT name,secret,leaf FROM keys").fetchall()
    db.execute("BEGIN IMMEDIATE")
    for key_name, blob, saved_leaf in rows:
        raw = win32crypt.CryptUnprotectData(blob, None, None, None, 1)[1]
        local = db.execute("SELECT secret,leaf FROM keys WHERE name=?", (key_name,)).fetchone()
        if local and win32crypt.CryptUnprotectData(local[0], None, None, None, 1)[1] != raw:
            raise SystemExit("Recovery key conflicts with local key: "+key_name)
        leaf = max(saved_leaf, local[1] if local else 0)
        if key_name.startswith("lms"):
            key_id = hashlib.sha256(raw).hexdigest()
            watermark = db.execute("SELECT next FROM journal.leaves WHERE id=?", (key_id,)).fetchone()
            if not watermark:
                raise SystemExit("Missing current LMS journal for "+key_name)
            leaf = max(leaf, watermark[0])
            db.execute("UPDATE journal.leaves SET next=? WHERE id=?", (leaf,key_id))
            db.execute("INSERT OR IGNORE INTO managed VALUES (?)", (key_name,))
        db.execute("INSERT INTO keys VALUES (?,?,?) ON CONFLICT(name) DO UPDATE SET leaf=excluded.leaf",
                   (key_name,blob,leaf))
    db.commit()
    print("Recovered keys without lowering any LMS signing index.")
    raise SystemExit
db.execute("BEGIN IMMEDIATE")
row = db.execute("SELECT secret,leaf FROM keys WHERE name=?", (name,)).fetchone()
if command in ("new-v2","successor-key"):
    if not re.fullmatch(r"lms(0|[1-9][0-9]*)",name) or not os.environ.get("AE_LEAF_AUTHORITY"):
        raise SystemExit("A v2 key requires its own epoch and independent allocator")
    owner = address(owner_secret())
    if owner != os.environ.get("AE_LEAF_OWNER"):
        raise SystemExit("V2 owner mismatch")
    if row and v2 != (owner,):
        raise SystemExit("Cannot assign a previously used key to policy v2")
    if command == "successor-key":
        parent = "lms"+str(int(name[3:])-1)
        old = db.execute("SELECT secret FROM keys JOIN v2_keys USING(name) WHERE name=? AND owner=?", (parent,owner)).fetchone()
        if not old:
            raise SystemExit("Missing original v2 parent")
        parent_secret=win32crypt.CryptUnprotectData(old[0],None,None,None,1)[1]
        if not sealed(parent_secret,owner,parent):
            raise SystemExit("Parent lacks its original sealed succession context")
        successor = child_seed(parent_secret)
        if row and win32crypt.CryptUnprotectData(row[0],None,None,None,1)[1] != successor:
            raise SystemExit("Another successor is staged. Restore the current backup into a separate empty wallet for succession.")
    if not row:
        db.execute("INSERT INTO v2_keys VALUES (?,?)",(name,owner))
        v2 = (owner,)
if row is None:
    if command not in ("init","new","new-v2","successor-key"):
        raise SystemExit("Missing wallet key")
    secret = successor if command == "successor-key" else os.urandom(48 if name.startswith("lms") else 32)
    blob = win32crypt.CryptProtectData(secret, "ae_uat test key", None, None, None, 1)
    db.execute("INSERT INTO keys VALUES (?,?,0)", (name, blob))
    if v2:
        db.execute("INSERT INTO v2_bindings VALUES (?,?)",(name,binding_tag(secret,v2[0],name)))
    leaf = 0
else:
    secret = win32crypt.CryptUnprotectData(row[0], None, None, None, 1)[1]
    leaf = row[1]
if name.startswith("lms"):
    key_id = hashlib.sha256(secret).hexdigest()
    watermark = db.execute("SELECT next FROM journal.leaves WHERE id=?", (key_id,)).fetchone()
    managed = db.execute("SELECT 1 FROM managed WHERE name=?", (name,)).fetchone()
    if (command == "enroll" or row is None) and not watermark:
        if managed:
            raise SystemExit("LMS journal missing. Signing disabled.")
        db.execute("INSERT INTO journal.leaves VALUES (?,?)", (key_id, leaf))
        watermark = (leaf,)
    if watermark:
        db.execute("INSERT OR IGNORE INTO managed VALUES (?)", (name,))
        leaf = max(leaf, watermark[0])
    elif managed or command in ("new", "status", "sign", "spend", "rotate"):
        raise SystemExit("LMS journal missing or key has not been enrolled.")
    binding = db.execute("SELECT owner,authority FROM remote_keys WHERE name=?", (name,)).fetchone()
    authority = os.environ.get("AE_LEAF_AUTHORITY")
    key = LmsPrivateKey(lmots_type=lmots_sha256_n32_w2, SEED=secret[:32], I=secret[32:], q=leaf)
    public_id = hashlib.sha256(key.I + key.pub).hexdigest()
    if not binding and (command == "enroll-remote" or row is None and authority):
        owner = os.environ.get("AE_LEAF_OWNER")
        if not owner or not authority:
            raise SystemExit("Configure AE_LEAF_OWNER and the independent authority before enrollment.")
        leaf = remote("register", owner, public_id, leaf, secret=secret if v2 else None)
        db.execute("INSERT INTO remote_keys VALUES (?,?,?)", (name,owner,authority))
        binding = (owner,authority)
    if authority and not binding:
        raise SystemExit("LMS key must be enrolled in the configured authority.")
    if binding:
        if binding[1] != authority or (os.environ.get("AE_LEAF_OWNER") or binding[0]) != binding[0]:
            raise SystemExit("Independent LMS authority or account does not match the key binding.")
        action = "spend" if command == "sign" else command
        target = None
        if v2 and action in ("spend","rotate"):
            raw_owner=Ed25519PrivateKey.from_private_bytes(owner_secret()).public_key().public_bytes_raw()
            prefix=(b"AE-LMS\x02"+(b"\x02" if action=="rotate" else b"\x03")+b"\x00\x06ae_uat"+
                    raw_owner+int(name[3:]).to_bytes(8,"big"))
            message=bytes.fromhex(sys.argv[3])
            if (not message.startswith(prefix) or
                    len(message)!=len(prefix)+8+(48 if action=="rotate" else 32)+8 or
                    not int.from_bytes(message[len(prefix):len(prefix)+8],"big")):
                raise SystemExit("Incorrect v2 signing purpose or key context")
            if action=="rotate":
                target=message[-56:-8].hex()
        remote_index = remote(action if action in ("spend","rotate") else "status", binding[0], public_id,
                              secret=secret if v2 else None,target=target)
        if type(remote_index) is not int or not leaf <= remote_index <= 32:
            raise SystemExit("Independent LMS authority is behind the local signing index.")
        leaf = remote_index
if command in ("sign", "spend", "rotate"):
    if not name.startswith("lms"):
        raise SystemExit("Expected LMS signing key")
    if leaf >= (30 if command != "rotate" else (31 if v2 else 32)):
        raise SystemExit("LMS signing slots exhausted or reserved for rotation.")
    db.execute("UPDATE keys SET leaf=? WHERE name=?", (leaf+1,name))
    if watermark:
        db.execute("UPDATE journal.leaves SET next=? WHERE id=?", (leaf+1,key_id))
db.commit()
if name.startswith("lms"):
    key.q = leaf
    if command == "succession-proof":
        if not v2 or not sealed(secret,v2[0],name) or address(owner_secret()) != v2[0] or not binding or binding[0] != v2[0]:
            raise SystemExit("Succession requires the original v2 owner binding")
        print(json.dumps(certificate(secret,owner_secret(),int(name[3:]),int(sys.argv[3]))))
    elif command in ("sign", "spend", "rotate"):
        if os.environ.get("AE_WALLET_SIGN_STOP") == "after-reservation":
            os._exit(91)
        print(key.sign(bytes.fromhex(sys.argv[3])).hex())
    else:
        print(json.dumps(dict(ident=key.I.hex(), root=key.pub.hex(), remaining=max(0,(31 if v2 else 32)-leaf),
                              policy=2 if v2 else 1, sealed=bool(v2 and sealed(secret,v2[0],name)))))
else:
    # Private pipe to the local transaction builder.
    if command not in ("init","load"):
        raise SystemExit("Invalid ordinary account key operation")
    print(secret.hex())
