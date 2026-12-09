"""Authenticated, portable backup of one LMS epoch and its testnet accounts."""
import hashlib
import json
import os
import tempfile
from pathlib import Path

from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

LABEL = b"AE-UAT LMS wallet backup v1\0"


def cipher():
    key_file = os.environ.get("AE_WALLET_RECOVERY_KEY_FILE")
    if not key_file:
        raise ValueError("Set AE_WALLET_RECOVERY_KEY_FILE to a separately stored random 32-byte file.")
    key = Path(key_file).read_bytes()
    if len(key) != 32:
        raise ValueError("The recovery key must be exactly 32 random bytes.")
    return AESGCM(key)


def address(seed):
    raw = Ed25519PrivateKey.from_private_bytes(seed).public_key().public_bytes_raw()
    check = hashlib.sha256(hashlib.sha256(raw).digest()).digest()[:4]
    payload = raw+check
    integer = int.from_bytes(payload,"big")
    symbols = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
    result = ""
    while integer:
        integer, digit = divmod(integer,58)
        result = symbols[digit]+result
    return "ak_"+"1"*(len(payload)-len(payload.lstrip(b"\0")))+result


def read_backup(file):
    cipher_bytes = file.read_bytes()
    if not cipher_bytes.startswith(LABEL):
        raise ValueError("Unsupported wallet backup format")
    payload = cipher_bytes[len(LABEL):]
    return json.loads(cipher().decrypt(payload[:12],payload[12:],LABEL))


def write_backup(file, payload):
    if file.parent.resolve() == Path(os.environ["AE_WALLET_RECOVERY_KEY_FILE"]).resolve().parent:
        raise ValueError("Store the recovery key and encrypted backup in separate directories.")
    nonce = os.urandom(12)
    content = LABEL+nonce+cipher().encrypt(nonce,json.dumps(payload).encode(),LABEL)
    fd, draft = tempfile.mkstemp(dir=file.parent,prefix=".backup-",suffix=".tmp")
    try:
        with os.fdopen(fd,"wb") as output:
            output.write(content)
            output.flush()
            os.fsync(output.fileno())
        try:
            os.link(draft,file)
        except FileExistsError:
            if read_backup(file) != payload:
                raise ValueError("Another key already occupies this backup path")
    finally:
        Path(draft).unlink(missing_ok=True)
