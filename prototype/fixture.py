"""One fresh in-memory LMS key per dry run. Only public data leaves this process."""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools-lib"))
from pyhsslms import LmsPrivateKey, lmots_sha256_n32_w1, lmots_sha256_n32_w2

width = int(sys.argv[1])
message = bytes.fromhex(sys.argv[2])
key = LmsPrivateKey(lmots_type={1: lmots_sha256_n32_w1, 2: lmots_sha256_n32_w2}[width])
signature = key.sign(message)
assert key.publicKey().verify(message, signature)
assert not key.publicKey().verify(message + b"!", signature)
print(json.dumps(dict(ident=key.I.hex(), root=key.pub.hex(), sig=signature.hex())))
