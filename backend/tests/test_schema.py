import pytest
from pydantic import ValidationError

from hh_relay.ids import new_ulid
from hh_relay.schema import SendInput


def test_reply_requires_in_reply_to():
    with pytest.raises(ValidationError):
        SendInput(type="reply", feature_id="FEAT-recs", text="x", client_msg_id=new_ulid())


def test_wait_only_on_question():
    with pytest.raises(ValidationError):
        SendInput(type="update", feature_id="f", text="x", wait=True, client_msg_id=new_ulid())


def test_rejected_not_client_settable():
    with pytest.raises(ValidationError):
        SendInput(type="rejected", feature_id="f", text="x", client_msg_id=new_ulid())


def test_text_too_long():
    with pytest.raises(ValidationError):
        SendInput(type="question", feature_id="f", text="a" * 32001, client_msg_id=new_ulid())


def test_role_is_free_form():
    from pydantic import TypeAdapter

    from hh_relay.schema import Role

    ta = TypeAdapter(Role)
    assert ta.validate_python("designer") == "designer"
    assert ta.validate_python("") == ""
    with pytest.raises(ValidationError):
        ta.validate_python("x" * 41)


def test_send_input_to_defaults_none_and_accepts_value():
    base = dict(type="update", feature_id="f", text="x", client_msg_id=new_ulid())
    assert SendInput(**base).to is None
    assert SendInput(**base, to="abc").to == "abc"
