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
    """First letter of name, uppercased; disambiguated against partner's prefix
    if it collides, two letters if available, else a digit appended.
    'P' (or 'P2' on collision) if the name has no Latin letter at all -- this
    also covers two names that are both letter-less (e.g. both CJK), which
    would otherwise both compute 'P' and collide on the questions table's
    primary key.
    """
    letters = re.findall(r"[A-Za-z]", name)
    candidate = letters[0].upper() if letters else "P"
    if partner_prefix is None or partner_prefix.upper() != candidate:
        return candidate
    if len(letters) >= 2:
        two_letter = "".join(letters[:2]).upper()
        if two_letter.upper() != partner_prefix.upper():
            return two_letter
    return f"{candidate}2"


def question_id(prefix: str, n: int) -> str:
    return f"{prefix}-Q{n}"


def new_ulid() -> str:
    return str(ULID())
