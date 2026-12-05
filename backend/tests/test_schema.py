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
