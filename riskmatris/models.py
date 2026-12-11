"""Pydantic request/response models and typed dicts for internal state.

The session/risk structures are stored as plain dicts (they are serialized to
SQLite as JSON), so full Pydantic models would require conversion at every
boundary. Instead, ``Session``/``Risk``/``Vote`` are TypedDicts: zero runtime
cost, but the keys are documented and type-checked.
"""

from typing import TypedDict

from pydantic import BaseModel, Field

# ---------------------------------------------------------------------------
# Typed dicts for the internal session/risk state
# ---------------------------------------------------------------------------


class Vote(TypedDict):
    probability: int
    consequence: int
    updated_at: float


class Risk(TypedDict, total=False):
    number: int
    label: str
    votes: dict[str, Vote]
    revealed: bool
    locked: bool
    final_probability: int | None
    final_consequence: int | None


class Session(TypedDict, total=False):
    session_id: str
    admin_token: str
    title: str
    threshold: int
    matrix_size: int  # 3, 4 (default) or 5; missing in old sessions = 4
    created_at: float
    updated_at: float
    active_risk_number: int
    risks: list[Risk]


# ---------------------------------------------------------------------------
# HTTP request/response models
# ---------------------------------------------------------------------------


class CreateSessionRequest(BaseModel):
    title: str | None = "Riskanalys"
    threshold: int | None = Field(default=4, ge=1, le=50)
    matrix_size: int | None = Field(default=4, ge=3, le=5)


class HealthResponse(BaseModel):
    status: str
    active_sessions: int
    db_path: str
    version: str


class CreateSessionResponse(BaseModel):
    session_id: str
    admin_token: str
    title: str
    threshold: int
    matrix_size: int
    lan_ip: str
    expires_at: float


class WsTicketResponse(BaseModel):
    ticket: str
    expires_in: int


class ConsumeHandoverRequest(BaseModel):
    token: str


class HandoverConsumeResponse(BaseModel):
    admin_token: str
