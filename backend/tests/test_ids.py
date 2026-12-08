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


def test_prefix_for_no_letter_collision_is_disambiguated():
    # Two names with no Latin letter at all (e.g. both CJK) must not both
    # compute 'P': that would collide on the questions table's primary key
    # (pairing_id, question_id) the first time the second peer asks anything.
    first = prefix_for("田中")
    assert first == "P"
    second = prefix_for("山田", first)
    assert second != first
    assert second == "P2"


def test_prefix_for_single_letter_collision_is_disambiguated():
    # A one-letter name can't produce a two-letter disambiguation, so it must
    # fall back to a digit suffix instead of silently colliding.
    assert prefix_for("D", "D") == "D2"


def test_prefix_for_avoids_every_taken_prefix_in_a_room():
    assert prefix_for("Deepak", "D", "DE") == "D2"
    assert prefix_for("Dee", "D", "DE", "D2") == "D3"


def test_question_id():
    assert question_id("M", 3) == "M-Q3"
