from typing import Annotated, Literal

from pydantic import BaseModel, Field, model_validator

MessageType = Literal["handoff", "question", "reply", "update", "done", "rejected"]
Mode = Literal["manual", "auto"]
Role = Annotated[str, Field(max_length=40)]
BROADCAST = "*"


class SendInput(BaseModel):
    type: MessageType
    feature_id: str = Field(min_length=1, max_length=64, pattern=r"^[A-Za-z0-9._-]+$")
    text: str = Field(min_length=1, max_length=32000)
    in_reply_to: str | None = Field(default=None, max_length=128)
    wait: bool | None = None
    supersedes: str | None = Field(default=None, max_length=128)
    to: str | None = Field(default=None, max_length=64)
    client_msg_id: str = Field(max_length=128)

    @model_validator(mode="after")
    def _check_type_rules(self):
        if self.type == "rejected":
            raise ValueError("'rejected' is set by the relay, not by clients")
        if self.type == "reply" and self.in_reply_to is None:
            raise ValueError("'reply' requires in_reply_to")
        if self.wait is not None and self.type != "question":
            raise ValueError("'wait' may only be set when type is 'question'")
        return self


class Message(BaseModel):
    msg_id: str
    pairing_id: str
    from_peer: str
    to_peer: str
    feature_id: str
    type: MessageType
    text: str
    seq: int
    question_id: str | None
    in_reply_to: str | None
    ref_msg_id: str | None
    wait: bool | None
    supersedes: str | None
    status: Literal["delivered", "accepted", "rejected"]
    created_at: str
