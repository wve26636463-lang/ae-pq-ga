"""Windows testnet wallet. Atomically reserve each LMS leaf before signing."""
import json
import os
from pathlib import Path
import sqlite3
import sys
import win32crypt
import hashlib

root = Path(__file__).resolve().parent
sys.path.insert(0, str(root.parent / "tools-lib"))
from pyhsslms import LmsPrivateKey, lmots_sha256_n32_w2

store = root / ".testwallet"
store.mkdir(exist_ok=True)
db = sqlite3.connect(store / "wallet.db", isolation_level=None)
db.execute("CREATE TABLE IF NOT EXISTS keys(name TEXT PRIMARY KEY, secret BLOB, leaf INTEGER)")
db.execute("CREATE TABLE IF NOT EXISTS managed(name TEXT PRIMARY KEY)")
db.execute("ATTACH DATABASE ? AS journal", (str(root / ".leaf-journal.db"),))
db.execute("CREATE TABLE IF NOT EXISTS journal.leaves(id TEXT PRIMARY KEY, next INTEGER)")
command, name = sys.argv[1:3]
if command in ("backup", "recover"):
    filename = Path(name).resolve()
    if filename in (Path(store / "wallet.db").resolve(), Path(root / ".leaf-journal.db").resolve()):
        raise SystemExit("Choose a separate backup file.")
    if command == "backup":
        with filename.open("xb"):
            pass
        with sqlite3.connect(filename) as backup:
            db.backup(backup, name="main")
        print("Backed up the encrypted keys database.")
        raise SystemExit
    with sqlite3.connect(filename.as_uri()+"?mode=ro", uri=True) as backup:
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
if row is None:
    assert command in ("init", "new")
    secret = os.urandom(48 if name.startswith("lms") else 32)
    blob = win32crypt.CryptProtectData(secret, "ae_uat test key", None, None, None, 1)
    db.execute("INSERT INTO keys VALUES (?,?,0)", (name, blob))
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
if command in ("sign", "spend", "rotate"):
    assert name.startswith("lms")
    if leaf >= (30 if command == "spend" else 32):
        raise SystemExit("LMS signing slots exhausted or reserved for rotation.")
    db.execute("UPDATE keys SET leaf=leaf+1 WHERE name=?", (name,))
    if watermark:
        db.execute("UPDATE journal.leaves SET next=? WHERE id=?", (leaf+1,key_id))
db.commit()
if name.startswith("lms"):
    key = LmsPrivateKey(lmots_type=lmots_sha256_n32_w2, SEED=secret[:32], I=secret[32:], q=leaf)
    if command in ("sign", "spend", "rotate"):
        print(key.sign(bytes.fromhex(sys.argv[3])).hex())
    else:
        print(json.dumps(dict(ident=key.I.hex(), root=key.pub.hex(), remaining=32-leaf)))
else:
    # Private pipe to the local transaction builder.
    assert command in ("init", "load")
    print(secret.hex())
