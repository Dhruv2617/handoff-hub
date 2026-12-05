import re
import secrets
from collections.abc import Callable

from ulid import ULID

PAIR_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTVWXYZ23456789"


def _pick(rand: Callable[[], float] | None) -> str:
    if rand is None:
        return secrets.choice(PAIR_CODE_ALPHABET)
    index = min(int(rand() * len(PAIR_CODE_ALPHABET)), len(PAIR_CODE_ALPHABET) - 1)
    return PAIR_CODE_ALPHABET[index]


def new_pair_code(rand: Callable[[], float] | None = None) -> str:
    """Return a pair code in the form XXXX-XXXX."""
    first = "".join(_pick(rand) for _ in range(4))
    second = "".join(_pick(rand) for _ in range(4))
    return f"{first}-{second}"


def prefix_for(name: str, partner_prefix: str | None = None) -> str:
    """First letter of name, uppercased; two letters if it clashes with partner's prefix; 'P' if no letter."""
    letters = re.findall(r"[A-Za-z]", name)
    if not letters:
        return "P"
    if partner_prefix is not None and partner_prefix.upper() == letters[0].upper() and len(letters) >= 2:
        return "".join(letters[:2]).upper()
    return letters[0].upper()


def question_id(prefix: str, n: int) -> str:
    return f"{prefix}-Q{n}"


def new_ulid() -> str:
    return str(ULID())
