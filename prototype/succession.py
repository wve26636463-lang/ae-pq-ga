"""One fixed LMS certificate per v2 root. Only the window proof varies."""
import hashlib
import hmac
from pyhsslms import LmsPrivateKey, lmots_sha256_n32_w2
from pyhsslms.pyhsslms import checksum, coef
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey


def derive(secret, label):
    return hmac.digest(secret, b"AE-UAT/LMS/v2/" + label, "sha256")


def child_seed(secret):
    return derive(secret, b"successor-seed") + derive(secret, b"successor-I")[:16]


def window_proof(secret, window):
    if not 0 <= window < 65536:
        raise ValueError("Outside the v2 succession horizon")
    key = derive(secret, b"activation")
    def token(i):
        return hmac.digest(key, i.to_bytes(2, "big"), "sha256")
    nodes = [hashlib.sha256(b"\x00" + token(i)).digest() for i in range(65536)]
    index, path = window, []
    while len(nodes) > 1:
        path.append(nodes[index ^ 1])
        nodes = [hashlib.sha256(b"\x01" + a + b).digest() for a, b in zip(nodes[::2], nodes[1::2])]
        index //= 2
    return nodes[0], token(window), b"".join(path)


def certificate(secret, owner_seed, epoch, window):
    # The caller obtains owner and epoch from the key's immutable local binding.
    owner = Ed25519PrivateKey.from_private_bytes(owner_seed).public_key().public_bytes_raw()
    child = child_seed(secret)
    successor = LmsPrivateKey(lmots_type=lmots_sha256_n32_w2, SEED=child[:32], I=child[32:])
    anchor, token, path = window_proof(secret, window)
    message = (bytes.fromhex("41452d4c4d5302040006") + b"ae_uat" + owner + epoch.to_bytes(8, "big")
               + successor.I + successor.pub + anchor)
    parent = LmsPrivateKey(lmots_type=lmots_sha256_n32_w2, SEED=secret[:32], I=secret[32:])
    # RFC 8554 Algorithms 3/6 with a domain-separated PRF randomizer. Reconstructing
    # the same certificate must never produce a second LM-OTS digest at leaf 31.
    q = (31).to_bytes(4, "big")
    salt = derive(secret, b"succession-C/" + message)
    prefix = parent.I + q
    digest = hashlib.sha256(prefix + b"\x81\x81" + salt + message).digest()
    digits = digest + checksum(digest, 2, 6)
    chains = []
    for i in range(133):
        start = prefix + i.to_bytes(2, "big")
        value = hashlib.sha256(start + b"\xff" + secret[:32]).digest()
        for j in range(coef(digits, i, 2)):
            value = hashlib.sha256(start + bytes([j]) + value).digest()
        chains.append(value)
    sig = q + lmots_sha256_n32_w2 + salt + b"".join(chains) + parent.lms_type + b"".join(parent.path(63))
    if not parent.publicKey().verify(message, sig):
        raise ValueError("Invalid succession certificate")
    return dict(ident=successor.I.hex(), root=successor.pub.hex(), anchor=anchor.hex(),
                token=token.hex(), path=path.hex(), sig=sig.hex())
