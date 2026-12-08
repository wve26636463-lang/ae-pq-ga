"""Windows testnet wallet. Atomically reserve each LMS leaf before signing."""
import json
import os
from pathlib import Path
import sqlite3
import sys
import win32crypt

root = Path(__file__).resolve().parent
sys.path.insert(0, str(root.parent / "tools-lib"))
from pyhsslms import LmsPrivateKey, lmots_sha256_n32_w2

store = root / ".testwallet"
store.mkdir(exist_ok=True)
db = sqlite3.connect(store / "wallet.db", isolation_level=None)
db.execute("CREATE TABLE IF NOT EXISTS keys(name TEXT PRIMARY KEY, secret BLOB, leaf INTEGER)")
command, name = sys.argv[1:3]
db.execute("BEGIN IMMEDIATE")
row = db.execute("SELECT secret,leaf FROM keys WHERE name=?", (name,)).fetchone()
if row is None:
    assert command == "init"
    secret = os.urandom(48 if name.startswith("lms") else 32)
    blob = win32crypt.CryptProtectData(secret, "ae_uat test key", None, None, None, 1)
    db.execute("INSERT INTO keys VALUES (?,?,0)", (name, blob))
    leaf = 0
else:
    secret = win32crypt.CryptUnprotectData(row[0], None, None, None, 1)[1]
    leaf = row[1]
if command == "sign":
    assert name.startswith("lms") and leaf < 32
    db.execute("UPDATE keys SET leaf=leaf+1 WHERE name=?", (name,))
db.commit()
if name.startswith("lms"):
    key = LmsPrivateKey(lmots_type=lmots_sha256_n32_w2, SEED=secret[:32], I=secret[32:], q=leaf)
    if command == "sign":
        print(key.sign(bytes.fromhex(sys.argv[3])).hex())
    else:
        print(json.dumps(dict(ident=key.I.hex(), root=key.pub.hex())))
else:
    # Private pipe to the local transaction builder.
    assert command in ("init", "load")
    print(secret.hex())
