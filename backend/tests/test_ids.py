import re

from hh_relay.ids import new_pair_code, prefix_for, question_id


def test_pair_code_format():
    assert re.fullmatch(
        r"[ABCDEFGHJKMNPQRSTVWXYZ23456789]{4}-[ABCDEFGHJKMNPQRSTVWXYZ23456789]{4}",
        new_pair_code(),
    )


def test_prefix_for():
    assert prefix_for("dhruv") == "D"
    assert prefix_for("Manish", "D") == "M"
    assert prefix_for("Deepak", "D") == "DE"
    assert prefix_for("123") == "P"


def test_question_id():
    assert question_id("M", 3) == "M-Q3"
