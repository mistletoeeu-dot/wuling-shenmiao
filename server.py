#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
五灵神庙 · 妖魔大逃杀 —— 公网多人实时联机服务端（含 SQLite 账号持久化）
基于 Python 3.12 标准库 asyncio + sqlite3，零外部依赖：
- 轻量化账号注册 / 登录 / 持久化游客 / 游客转正绑定（PBKDF2-SHA256 加盐密码 + 自动免登 Token）
- 余额、累计盈亏、胜率、连胜实时落库，退出重进绝不重置货币
- 盈利榜 / 胜率榜双排行榜 + 房主拨款系统 + 空房镇魔赏金 + 离房即时清理
- 单端口同托管 HTTP/1.1 Keep-Alive（GET/HEAD/POST）+ Gzip 极速静态分发 + RFC 6455 WebSocket
"""

import asyncio
import base64
import gzip
import hashlib
import hmac
import json
import math
import mimetypes
import os
import random
import re
import secrets
import socket
import sqlite3
import struct
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple
from urllib.parse import parse_qs, unquote, urlparse

HOST = os.environ.get("WULING_HOST", "0.0.0.0")
PORT = int(os.environ.get("PORT") or os.environ.get("WULING_PORT") or "8855")
BASE_DIR = Path(__file__).resolve().parent
WEB_DIR = BASE_DIR / "web"
PUBLIC_URL_FILE = BASE_DIR / ".public_url"
DB_PATH = Path(os.environ.get("WULING_DB_PATH") or str(BASE_DIR / "data" / "wuling.db"))

WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
INITIAL_BALANCE = 2000
MAX_CHAT_LEN = 80
MAX_EMOTE_LEN = 20
MAX_HISTORY = 30
LOCKING_DURATION = 2.0
PATROL_DURATION = 4.6
RESULT_DURATION = 5.2
WS_KEEPALIVE_INTERVAL = 22.0

USERNAME_RE = re.compile(r"^[\u4e00-\u9fa5A-Za-z0-9_]{2,14}$")

TEMPLES = [
    {
        "id": 0,
        "name": "金灵殿",
        "element": "金",
        "subtitle": "庚金剑阁",
        "color": "#e5b452",
        "glow": "rgba(229, 180, 82, 0.65)",
        "asset": "/assets/temple_gold.webp",
    },
    {
        "id": 1,
        "name": "木灵阁",
        "element": "木",
        "subtitle": "青木药轩",
        "color": "#3ec48f",
        "glow": "rgba(62, 196, 143, 0.65)",
        "asset": "/assets/temple_wood.webp",
    },
    {
        "id": 2,
        "name": "水灵亭",
        "element": "水",
        "subtitle": "玄水龙潭",
        "color": "#4ba8e2",
        "glow": "rgba(75, 168, 226, 0.65)",
        "asset": "/assets/temple_water.webp",
    },
    {
        "id": 3,
        "name": "火灵坛",
        "element": "火",
        "subtitle": "离火丹台",
        "color": "#ec5947",
        "glow": "rgba(236, 89, 71, 0.65)",
        "asset": "/assets/temple_fire.webp",
    },
    {
        "id": 4,
        "name": "土灵祠",
        "element": "土",
        "subtitle": "厚土镇岳",
        "color": "#d49b57",
        "glow": "rgba(212, 155, 87, 0.65)",
        "asset": "/assets/temple_earth.webp",
    },
]

BOT_NAMES = [
    "青云剑仙", "墨渊尊者", "灵汐仙子", "玄霄真人", "苏挽风", "赤阳道君",
    "白芷灵师", "凌霜剑客", "楚寒夜", "云舒长老", "南宫羽", "叶知秋",
    "沈惊鸿", "陆尘散人", "顾清欢", "沐瑶", "萧瑟客", "江枫渔火",
    "林清玄", "洛璃", "司徒明月", "闻人听雪",
]

BOT_EMOTES = [
    "稳了！", "别跟风", "赌一把！", "妖魔别来", "极限换房！", "人少吃大肉", "请求集合！", "🙏", "😱", "🔥"
]

_STATIC_CACHE: Dict[str, Tuple[float, bytes, bytes, str, str]] = {}


def hash_password(password: str, salt: Optional[str] = None) -> str:
    s = salt or secrets.token_hex(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), s.encode("ascii"), 100000)
    return f"{s}${base64.b64encode(dk).decode('ascii')}"


def verify_password(password: str, stored: str) -> bool:
    if "$" not in stored:
        return False
    salt, expected = stored.split("$", 1)
    actual = hash_password(password, salt).split("$", 1)[1]
    return hmac.compare_digest(actual, expected)


# ==============================================================================
# SQLite 账号与资产持久化存储（零外部依赖）
# ==============================================================================

class AccountStore:
    def __init__(self, db_path: Path):
        self.db_path = db_path
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self.conn = sqlite3.connect(str(self.db_path), check_same_thread=False)
        self.conn.row_factory = sqlite3.Row
        self._init_schema()

    def _init_schema(self) -> None:
        with self.conn:
            self.conn.execute("PRAGMA journal_mode=WAL;")
            self.conn.execute(
                """
                CREATE TABLE IF NOT EXISTS accounts (
                    account_id TEXT PRIMARY KEY,
                    username TEXT UNIQUE COLLATE NOCASE,
                    password_hash TEXT,
                    nickname TEXT NOT NULL,
                    avatar_idx INTEGER NOT NULL DEFAULT 0,
                    balance INTEGER NOT NULL DEFAULT 2000,
                    win_streak INTEGER NOT NULL DEFAULT 0,
                    max_streak INTEGER NOT NULL DEFAULT 0,
                    total_profit INTEGER NOT NULL DEFAULT 0,
                    wins INTEGER NOT NULL DEFAULT 0,
                    rounds_played INTEGER NOT NULL DEFAULT 0,
                    auth_token TEXT UNIQUE NOT NULL,
                    is_guest INTEGER NOT NULL DEFAULT 0,
                    last_ip TEXT DEFAULT '',
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL
                )
                """
            )
            self.conn.execute("CREATE INDEX IF NOT EXISTS idx_accounts_token ON accounts(auth_token);")

    @staticmethod
    def _row_to_dict(row: Optional[sqlite3.Row]) -> Optional[Dict[str, Any]]:
        if row is None:
            return None
        d = dict(row)
        d["is_guest"] = bool(d["is_guest"])
        rp = d["rounds_played"]
        d["win_rate"] = round((d["wins"] / rp) * 100.0, 1) if rp > 0 else 0.0
        d.pop("password_hash", None)
        return d

    def get_by_token(self, token: str) -> Optional[Dict[str, Any]]:
        if not token:
            return None
        row = self.conn.execute("SELECT * FROM accounts WHERE auth_token = ?", (token.strip(),)).fetchone()
        return self._row_to_dict(row)

    def get_by_id(self, account_id: str) -> Optional[Dict[str, Any]]:
        if not account_id:
            return None
        row = self.conn.execute("SELECT * FROM accounts WHERE account_id = ?", (account_id,)).fetchone()
        return self._row_to_dict(row)

    def register(self, username: str, password: str, avatar_idx: int = 0, client_ip: str = "") -> Tuple[bool, Any]:
        uname = (username or "").strip()
        pwd = password or ""
        if not USERNAME_RE.match(uname):
            return False, "账号名需为 2~14 位中英文、数字或下划线。"
        if len(pwd) < 4 or len(pwd) > 32:
            return False, "密码长度需在 4~32 位之间。"

        existing = self.conn.execute("SELECT 1 FROM accounts WHERE username = ?", (uname,)).fetchone()
        if existing:
            return False, f"账号「{uname}」已被注册，请直接登录或更换道号。"

        now = int(time.time())
        account_id = f"u_{secrets.token_hex(6)}"
        token = secrets.token_urlsafe(24)
        pwd_hash = hash_password(pwd)
        avatar = int(avatar_idx) % 4
        with self.conn:
            self.conn.execute(
                """
                INSERT INTO accounts (
                    account_id, username, password_hash, nickname, avatar_idx,
                    balance, auth_token, is_guest, last_ip, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
                """,
                (account_id, uname, pwd_hash, uname[:12], avatar, INITIAL_BALANCE, token, client_ip, now, now),
            )
        return True, self.get_by_id(account_id)

    def login(self, username: str, password: str, client_ip: str = "") -> Tuple[bool, Any]:
        uname = (username or "").strip()
        pwd = password or ""
        if not uname or not pwd:
            return False, "请输入账号和密码。"
        row = self.conn.execute("SELECT * FROM accounts WHERE username = ?", (uname,)).fetchone()
        if not row or not row["password_hash"] or not verify_password(pwd, row["password_hash"]):
            return False, "账号不存在或密码错误。"
        now = int(time.time())
        # 复用已有 token，多设备共享账号不互踢本地凭证（WebSocket 连入时仍防双开刷币）
        with self.conn:
            self.conn.execute(
                "UPDATE accounts SET last_ip = ?, updated_at = ? WHERE account_id = ?",
                (client_ip, now, row["account_id"]),
            )
        return True, self.get_by_id(row["account_id"])

    def create_or_resume_guest(self, token: str = "", avatar_idx: int = 0, client_ip: str = "") -> Dict[str, Any]:
        if token:
            existing = self.get_by_token(token)
            if existing:
                return existing
        now = int(time.time())
        account_id = f"g_{secrets.token_hex(6)}"
        new_token = secrets.token_urlsafe(24)
        nick_prefix = random.choice(["玄墨道友", "青衣剑客", "扶摇散人", "太虚游侠", "栖霞灵修", "星河居士"])
        nickname = f"{nick_prefix}{random.randint(10, 99)}"
        avatar = int(avatar_idx) % 4
        with self.conn:
            self.conn.execute(
                """
                INSERT INTO accounts (
                    account_id, username, password_hash, nickname, avatar_idx,
                    balance, auth_token, is_guest, last_ip, created_at, updated_at
                ) VALUES (?, NULL, NULL, ?, ?, ?, ?, 1, ?, ?, ?)
                """,
                (account_id, nickname, avatar, INITIAL_BALANCE, new_token, client_ip, now, now),
            )
        acc = self.get_by_id(account_id)
        assert acc is not None
        return acc

    def bind_guest(self, token: str, username: str, password: str) -> Tuple[bool, Any]:
        acc = self.get_by_token(token)
        if not acc:
            return False, "当前登录态无效，请刷新重试。"
        if not acc["is_guest"]:
            return False, "当前已是正式注册账号，无需重复绑定。"
        uname = (username or "").strip()
        pwd = password or ""
        if not USERNAME_RE.match(uname):
            return False, "账号名需为 2~14 位中英文、数字或下划线。"
        if len(pwd) < 4 or len(pwd) > 32:
            return False, "密码长度需在 4~32 位之间。"
        existing = self.conn.execute("SELECT 1 FROM accounts WHERE username = ?", (uname,)).fetchone()
        if existing:
            return False, f"账号「{uname}」已被占用，请换一个名字。"
        now = int(time.time())
        pwd_hash = hash_password(pwd)
        with self.conn:
            self.conn.execute(
                """
                UPDATE accounts
                SET username = ?, password_hash = ?, nickname = ?, is_guest = 0, updated_at = ?
                WHERE account_id = ?
                """,
                (uname, pwd_hash, uname[:12], now, acc["account_id"]),
            )
        return True, self.get_by_id(acc["account_id"])

    def save_player_state(self, p: "PlayerState") -> None:
        if p.is_bot:
            return
        now = int(time.time())
        with self.conn:
            self.conn.execute(
                """
                UPDATE accounts
                SET nickname = ?, avatar_idx = ?, balance = ?, win_streak = ?,
                    max_streak = ?, total_profit = ?, wins = ?, rounds_played = ?, updated_at = ?
                WHERE account_id = ?
                """,
                (
                    p.nickname,
                    p.avatar_idx,
                    p.balance,
                    p.win_streak,
                    p.max_streak,
                    p.total_profit,
                    p.wins,
                    p.rounds_played,
                    now,
                    p.player_id,
                ),
            )


ACCOUNT_STORE = AccountStore(DB_PATH)


def get_public_url() -> Optional[str]:
    env_url = (os.environ.get("WULING_PUBLIC_URL") or "").strip().rstrip("/")
    if env_url:
        return env_url
    if PUBLIC_URL_FILE.is_file():
        try:
            txt = PUBLIC_URL_FILE.read_text(encoding="utf-8").strip().rstrip("/")
            if txt.startswith("http://") or txt.startswith("https://"):
                return txt
        except OSError:
            pass
    return None


def get_lan_ips() -> List[str]:
    ips: List[str] = []
    try:
        hostname = socket.gethostname()
        for info in socket.getaddrinfo(hostname, None, socket.AF_INET):
            ip = info[4][0]
            if not ip.startswith(("127.", "169.254.", "198.18.")):
                if ip not in ips:
                    ips.append(ip)
    except OSError:
        pass
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("8.8.8.8", 80))
            primary_ip = s.getsockname()[0]
            if primary_ip and not primary_ip.startswith(("127.", "169.254.", "198.18.")) and primary_ip not in ips:
                ips.insert(0, primary_ip)
    except OSError:
        pass
    return ips


def largest_remainder_distribute(total_pool: int, weights: Dict[str, int]) -> Dict[str, int]:
    if total_pool <= 0 or not weights:
        return {pid: 0 for pid in weights}
    weight_sum = sum(weights.values())
    if weight_sum <= 0:
        return {pid: 0 for pid in weights}

    exact = {pid: (total_pool * w) / weight_sum for pid, w in weights.items()}
    floors = {pid: math.floor(val) for pid, val in exact.items()}
    remainder = total_pool - sum(floors.values())
    if remainder > 0:
        order = sorted(
            weights.keys(),
            key=lambda pid: (exact[pid] - floors[pid], weights[pid], pid),
            reverse=True,
        )
        for pid in order[:remainder]:
            floors[pid] += 1
    return floors


# ==============================================================================
# RFC 6455 WebSocket 封装
# ==============================================================================

class WebSocketClosed(Exception):
    pass


class WebSocketClient:
    def __init__(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter, client_ip: str = ""):
        self.reader = reader
        self.writer = writer
        self.write_lock = asyncio.Lock()
        self.closed = False
        self.player_id: Optional[str] = None
        self.room_code: Optional[str] = None
        self.client_ip = client_ip
        peer = writer.get_extra_info("peername")
        self.addr = f"{peer[0]}:{peer[1]}" if peer else "unknown"

    async def send_json(self, payload: Dict[str, Any]) -> None:
        if self.closed:
            return
        data = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        await self._send_frame(0x1, data)

    async def send_ping(self) -> None:
        if not self.closed:
            await self._send_frame(0x9, b"hb")

    async def _send_frame(self, opcode: int, payload: bytes) -> None:
        if self.closed:
            return
        header = bytearray()
        header.append(0x80 | (opcode & 0x0F))
        length = len(payload)
        if length < 126:
            header.append(length)
        elif length < 65536:
            header.append(126)
            header.extend(struct.pack("!H", length))
        else:
            header.append(127)
            header.extend(struct.pack("!Q", length))
        async with self.write_lock:
            if self.closed:
                return
            try:
                self.writer.write(bytes(header) + payload)
                await self.writer.drain()
            except (ConnectionError, OSError, asyncio.CancelledError):
                self.closed = True

    async def close(self, code: int = 1000, reason: str = "") -> None:
        if self.closed:
            return
        try:
            payload = struct.pack("!H", code) + reason.encode("utf-8")[:100]
            await self._send_frame(0x8, payload)
        except Exception:
            pass
        self.closed = True
        try:
            self.writer.close()
            await self.writer.wait_closed()
        except Exception:
            pass

    async def recv_json(self) -> Dict[str, Any]:
        message_chunks: List[bytes] = []
        message_opcode: Optional[int] = None

        while True:
            try:
                head = await self.reader.readexactly(2)
            except (asyncio.IncompleteReadError, ConnectionError, OSError) as exc:
                self.closed = True
                raise WebSocketClosed() from exc

            b1, b2 = head[0], head[1]
            fin = bool(b1 & 0x80)
            opcode = b1 & 0x0F
            masked = bool(b2 & 0x80)
            length = b2 & 0x7F

            if length == 126:
                ext = await self.reader.readexactly(2)
                length = struct.unpack("!H", ext)[0]
            elif length == 127:
                ext = await self.reader.readexactly(8)
                length = struct.unpack("!Q", ext)[0]

            if length > 1024 * 1024:
                await self.close(1009, "Message too big")
                raise WebSocketClosed("Payload too large")

            mask_key = await self.reader.readexactly(4) if masked else None
            payload = await self.reader.readexactly(length) if length > 0 else b""
            if masked and mask_key:
                payload = bytes(payload[i] ^ mask_key[i & 3] for i in range(length))

            if opcode == 0x8:
                self.closed = True
                raise WebSocketClosed()
            if opcode == 0x9:
                await self._send_frame(0xA, payload)
                continue
            if opcode == 0xA:
                continue

            if opcode in (0x1, 0x2):
                message_opcode = opcode
                message_chunks = [payload]
            elif opcode == 0x0 and message_opcode is not None:
                message_chunks.append(payload)
            else:
                continue

            if fin and message_opcode == 0x1:
                raw_text = b"".join(message_chunks).decode("utf-8", errors="replace")
                return json.loads(raw_text)


# ==============================================================================
# 房间对局状态机
# ==============================================================================

@dataclass
class PlayerState:
    player_id: str
    nickname: str
    username: Optional[str] = None
    is_guest: bool = False
    avatar_idx: int = 0
    is_bot: bool = False
    balance: int = INITIAL_BALANCE
    temple_id: Optional[int] = None
    bet: int = 0
    win_streak: int = 0
    max_streak: int = 0
    total_profit: int = 0
    wins: int = 0
    rounds_played: int = 0
    online: bool = True
    last_seen: float = field(default_factory=time.time)
    slot_seed: float = field(default_factory=lambda: random.random())

    def persist(self) -> None:
        if not self.is_bot:
            ACCOUNT_STORE.save_player_state(self)

    def win_rate(self) -> float:
        if self.rounds_played <= 0:
            return 0.0
        return round((self.wins / self.rounds_played) * 100.0, 1)

    def to_public_dict(self) -> Dict[str, Any]:
        return {
            "id": self.player_id,
            "username": self.username,
            "is_guest": self.is_guest,
            "nickname": self.nickname,
            "avatar_idx": self.avatar_idx,
            "is_bot": self.is_bot,
            "balance": self.balance,
            "temple_id": self.temple_id,
            "bet": self.bet,
            "win_streak": self.win_streak,
            "max_streak": self.max_streak,
            "total_profit": self.total_profit,
            "wins": self.wins,
            "rounds_played": self.rounds_played,
            "win_rate": self.win_rate(),
            "online": self.online,
            "slot_seed": round(self.slot_seed, 4),
        }


class GameRoom:
    def __init__(
        self,
        code: str,
        name: str,
        is_public: bool = True,
        is_matchmaking: bool = False,
        betting_sec: int = 20,
        bot_count: int = 8,
        fee_rate: float = 0.05,
        empty_bounty_rate: float = 0.20,
    ):
        self.code = code
        self.name = name
        self.is_public = is_public
        self.is_matchmaking = is_matchmaking
        self.betting_sec = max(10, min(45, int(betting_sec)))
        self.bot_count = max(0, min(18, int(bot_count)))
        self.fee_rate = max(0.0, min(0.10, float(fee_rate)))
        self.empty_bounty_rate = max(0.0, min(0.50, float(empty_bounty_rate)))

        self.players: Dict[str, PlayerState] = {}
        self.clients: Dict[str, WebSocketClient] = {}
        self.host_id: Optional[str] = None
        self.fund_requests: Dict[str, Dict[str, Any]] = {}

        self.round_num: int = 0
        self.phase: str = "idle"
        self.phase_started_at: float = time.time()
        self.phase_ends_at: float = time.time()

        self.round_seed: str = ""
        self.demon_target: int = 0
        self.commit_hash: str = ""
        self.patrol_path: List[int] = []
        self.last_result: Optional[Dict[str, Any]] = None

        self.history: List[Dict[str, Any]] = []
        self.chat_log: List[Dict[str, Any]] = []
        self.last_human_activity: float = time.time()
        self.bot_actions_done: Set[str] = set()
        self._loop_task: Optional[asyncio.Task] = None

        self._sync_bots()

    def _sync_bots(self) -> None:
        current_bots = [pid for pid, p in self.players.items() if p.is_bot]
        idx = 0
        while len(current_bots) < self.bot_count:
            bot_id = f"bot_{idx}"
            idx += 1
            if bot_id in self.players:
                continue
            name = BOT_NAMES[(len(current_bots) + random.randint(0, len(BOT_NAMES) - 1)) % len(BOT_NAMES)]
            if any(p.nickname == name for p in self.players.values()):
                name = f"{name}{idx}"
            self.players[bot_id] = PlayerState(
                player_id=bot_id,
                nickname=name,
                avatar_idx=random.randint(0, 3),
                is_bot=True,
                balance=random.randint(1200, 3800),
            )
            current_bots.append(bot_id)
        while len(current_bots) > self.bot_count:
            pid = current_bots.pop()
            if self.phase == "betting" or self.players[pid].bet == 0:
                self.players.pop(pid, None)

    def purge_offline_humans(self) -> None:
        stale = [
            pid for pid, p in self.players.items()
            if not p.is_bot and not p.online and (self.phase == "betting" or p.bet == 0)
        ]
        for pid in stale:
            self.players.pop(pid, None)
            self.fund_requests.pop(pid, None)

    def real_online_count(self) -> int:
        return len(self.clients)

    def ensure_loop_running(self) -> None:
        if self._loop_task is None or self._loop_task.done():
            self._loop_task = asyncio.create_task(self._run_loop())

    def stop_loop(self) -> None:
        if self._loop_task and not self._loop_task.done():
            self._loop_task.cancel()

    def assign_host(self) -> None:
        if self.host_id and self.host_id in self.clients:
            return
        self.host_id = next(iter(self.clients.keys()), None)

    def start_new_round(self) -> None:
        self.round_num += 1
        self.phase = "betting"
        now = time.time()
        self.phase_started_at = now
        self.phase_ends_at = now + self.betting_sec
        self.bot_actions_done.clear()

        for pid, p in list(self.players.items()):
            if not p.is_bot and not p.online:
                self.players.pop(pid, None)
                self.fund_requests.pop(pid, None)
                continue
            p.temple_id = None
            p.bet = 0
            if p.is_bot and p.balance < 200:
                p.balance = random.randint(1200, 3200)
        self._sync_bots()

        self.round_seed = secrets.token_hex(16)
        self.demon_target = secrets.randbelow(len(TEMPLES))
        self.commit_hash = hashlib.sha256(
            f"{self.round_seed}:{self.demon_target}".encode("utf-8")
        ).hexdigest()
        self.patrol_path = []

    def _build_patrol_path(self) -> List[int]:
        others = [i for i in range(len(TEMPLES)) if i != self.demon_target]
        random.shuffle(others)
        return others[:3] + [self.demon_target]

    def _resolve_round(self) -> Dict[str, Any]:
        target = self.demon_target
        failed_players = [p for p in self.players.values() if p.bet > 0 and p.temple_id == target]
        survivor_players = [
            p for p in self.players.values() if p.bet > 0 and p.temple_id is not None and p.temple_id != target
        ]

        failed_pool = sum(p.bet for p in failed_players)
        survivor_pool = sum(p.bet for p in survivor_players)
        fee_amount = int(round(failed_pool * self.fee_rate)) if survivor_pool > 0 else 0
        distributable = max(0, failed_pool - fee_amount) if survivor_pool > 0 else 0
        bounty_triggered = False

        payouts_map: Dict[str, int] = {}
        if survivor_pool > 0 and distributable > 0:
            weights = {p.player_id: p.bet for p in survivor_players}
            payouts_map = largest_remainder_distribute(distributable, weights)
        elif survivor_pool > 0 and failed_pool == 0 and self.empty_bounty_rate > 0:
            bounty_triggered = True
            for p in survivor_players:
                payouts_map[p.player_id] = max(1, int(round(p.bet * self.empty_bounty_rate)))
            distributable = sum(payouts_map.values())

        player_outcomes: Dict[str, Dict[str, Any]] = {}

        for p in failed_players:
            p.rounds_played += 1
            p.win_streak = 0
            p.total_profit -= p.bet
            p.persist()
            player_outcomes[p.player_id] = {
                "survived": False,
                "temple_id": p.temple_id,
                "bet": p.bet,
                "reward": 0,
                "net": -p.bet,
                "balance": p.balance,
            }

        for p in survivor_players:
            bonus = payouts_map.get(p.player_id, 0)
            p.balance += p.bet + bonus
            p.rounds_played += 1
            p.wins += 1
            p.win_streak += 1
            if p.win_streak > p.max_streak:
                p.max_streak = p.win_streak
            p.total_profit += bonus
            p.persist()
            player_outcomes[p.player_id] = {
                "survived": True,
                "temple_id": p.temple_id,
                "bet": p.bet,
                "reward": bonus,
                "net": bonus,
                "balance": p.balance,
            }

        temple_totals = [0] * len(TEMPLES)
        temple_counts = [0] * len(TEMPLES)
        for p in self.players.values():
            if p.bet > 0 and p.temple_id is not None:
                temple_totals[p.temple_id] += p.bet
                temple_counts[p.temple_id] += 1

        record = {
            "round_num": self.round_num,
            "target": target,
            "target_name": TEMPLES[target]["name"],
            "failed_pool": failed_pool,
            "survivor_pool": survivor_pool,
            "fee_amount": fee_amount,
            "distributable": distributable,
            "bounty_triggered": bounty_triggered,
            "bounty_rate_pct": int(round(self.empty_bounty_rate * 100)),
            "failed_count": len(failed_players),
            "survivor_count": len(survivor_players),
            "temple_totals": temple_totals,
            "temple_counts": temple_counts,
            "commit_hash": self.commit_hash,
            "round_seed": self.round_seed,
            "timestamp": int(time.time()),
        }
        self.history.insert(0, record)
        if len(self.history) > MAX_HISTORY:
            self.history = self.history[:MAX_HISTORY]

        self.last_result = {**record, "outcomes": player_outcomes}
        return self.last_result

    async def _run_bot_step(self, now: float) -> bool:
        if self.phase != "betting" or self.bot_count <= 0:
            return False

        elapsed = now - self.phase_started_at
        remaining = self.phase_ends_at - now
        changed = False

        for bot in [p for p in self.players.values() if p.is_bot]:
            enter_key = f"enter:{bot.player_id}"
            juke_key = f"juke:{bot.player_id}"

            enter_delay = (bot.slot_seed * 0.62) * self.betting_sec + 0.5
            if enter_key not in self.bot_actions_done and elapsed >= enter_delay and remaining > 1.2:
                self.bot_actions_done.add(enter_key)
                choices = [20, 50, 50, 100, 100, 200, 300]
                affordable = [c for c in choices if c <= bot.balance]
                if affordable:
                    stake = random.choice(affordable)
                    bot.balance -= stake
                    bot.bet = stake
                    bot.temple_id = random.randint(0, len(TEMPLES) - 1)
                    changed = True

            elif (
                enter_key in self.bot_actions_done
                and juke_key not in self.bot_actions_done
                and bot.bet > 0
                and 1.2 < remaining < 5.5
                and bot.slot_seed > 0.70
            ):
                if random.random() < 0.28:
                    self.bot_actions_done.add(juke_key)
                    other_temples = [i for i in range(len(TEMPLES)) if i != bot.temple_id]
                    bot.temple_id = random.choice(other_temples)
                    changed = True
                    if random.random() < 0.40:
                        await self.broadcast({
                            "type": "emote",
                            "player_id": bot.player_id,
                            "nickname": bot.nickname,
                            "text": random.choice(BOT_EMOTES),
                        })
        return changed

    async def _run_loop(self) -> None:
        try:
            while True:
                now = time.time()
                if not self.clients:
                    if self.phase != "idle":
                        self.phase = "idle"
                    self.purge_offline_humans()
                    await asyncio.sleep(0.5)
                    continue

                if self.phase == "idle":
                    self.start_new_round()
                    await self.broadcast_state()

                elif self.phase == "betting":
                    bot_changed = await self._run_bot_step(now)
                    if bot_changed:
                        await self.broadcast_state()
                    if now >= self.phase_ends_at:
                        self.phase = "locking"
                        self.phase_started_at = now
                        self.phase_ends_at = now + LOCKING_DURATION
                        await self.broadcast_state()

                elif self.phase == "locking":
                    if now >= self.phase_ends_at:
                        self.phase = "patrol"
                        self.phase_started_at = now
                        self.phase_ends_at = now + PATROL_DURATION
                        self.patrol_path = self._build_patrol_path()
                        await self.broadcast_state()

                elif self.phase == "patrol":
                    if now >= self.phase_ends_at:
                        self.phase = "result"
                        self.phase_started_at = now
                        self.phase_ends_at = now + RESULT_DURATION
                        self._resolve_round()
                        await self.broadcast_state()

                elif self.phase == "result":
                    if now >= self.phase_ends_at:
                        self.start_new_round()
                        await self.broadcast_state()

                await asyncio.sleep(0.35)
        except asyncio.CancelledError:
            return

    def get_temple_stats(self) -> List[Dict[str, Any]]:
        totals = [0] * len(TEMPLES)
        counts = [0] * len(TEMPLES)
        real_counts = [0] * len(TEMPLES)
        for p in self.players.values():
            if p.bet > 0 and p.temple_id is not None:
                totals[p.temple_id] += p.bet
                counts[p.temple_id] += 1
                if not p.is_bot:
                    real_counts[p.temple_id] += 1

        grand_total = sum(totals)
        stats = []
        for t in TEMPLES:
            tid = t["id"]
            ev_pct: Optional[float] = None
            if grand_total > 0:
                sum_ratio = 0.0
                for j in range(len(TEMPLES)):
                    if j == tid:
                        continue
                    if totals[j] == 0 and self.empty_bounty_rate > 0:
                        sum_ratio += self.empty_bounty_rate / max(1e-6, (1.0 - self.fee_rate))
                    else:
                        denom = grand_total - totals[j]
                        if denom > 0:
                            sum_ratio += totals[j] / denom
                ev_pct = round((((1.0 - self.fee_rate) * sum_ratio - 1.0) / 5.0) * 100.0, 2)
            stats.append({
                **t,
                "pool": totals[tid],
                "count": counts[tid],
                "real_count": real_counts[tid],
                "ev_pct": ev_pct,
            })
        return stats

    def build_state_payload(self) -> Dict[str, Any]:
        now = time.time()
        reveal_target = self.demon_target if self.phase in ("patrol", "result") else None
        reveal_seed = self.round_seed if self.phase == "result" else None

        visible_players = [
            p.to_public_dict()
            for p in self.players.values()
            if p.is_bot or p.online or (self.phase in ("locking", "patrol", "result") and p.bet > 0)
        ]

        board_candidates = [
            p.to_public_dict()
            for p in self.players.values()
            if (not p.is_bot and p.online) or (p.is_bot and p.rounds_played > 0)
        ]

        leaderboard_profit = sorted(
            board_candidates,
            key=lambda x: (not x["is_bot"], x["total_profit"], x["balance"], x["wins"]),
            reverse=True,
        )[:16]

        leaderboard_winrate = sorted(
            board_candidates,
            key=lambda x: (not x["is_bot"], x["rounds_played"] > 0, x["win_rate"], x["wins"], x["total_profit"]),
            reverse=True,
        )[:16]

        online_humans = [
            p.to_public_dict()
            for p in self.players.values()
            if not p.is_bot and p.online
        ]

        return {
            "type": "state",
            "server_time": now,
            "global_online": ROOM_MANAGER.total_real_online(),
            "public_url": get_public_url(),
            "room": {
                "code": self.code,
                "name": self.name,
                "is_public": self.is_public,
                "is_matchmaking": self.is_matchmaking,
                "host_id": self.host_id,
                "betting_sec": self.betting_sec,
                "bot_count": self.bot_count,
                "fee_rate": self.fee_rate,
                "empty_bounty_rate": self.empty_bounty_rate,
                "real_online": self.real_online_count(),
            },
            "round": {
                "num": self.round_num,
                "phase": self.phase,
                "remaining_ms": max(0, int((self.phase_ends_at - now) * 1000)),
                "phase_duration_ms": max(1, int((self.phase_ends_at - self.phase_started_at) * 1000)),
                "commit_hash": self.commit_hash,
                "demon_target": reveal_target,
                "patrol_path": self.patrol_path if self.phase in ("patrol", "result") else [],
                "round_seed": reveal_seed,
            },
            "temples": self.get_temple_stats(),
            "players": visible_players,
            "online_humans": online_humans,
            "fund_requests": list(self.fund_requests.values()),
            "leaderboard_profit": leaderboard_profit,
            "leaderboard_winrate": leaderboard_winrate,
            "history": self.history,
            "last_result": self.last_result if self.phase == "result" else None,
            "chat": self.chat_log[-30:],
        }

    async def broadcast(self, payload: Dict[str, Any]) -> None:
        items = list(self.clients.items())
        if not items:
            return
        await asyncio.gather(
            *(client.send_json(payload) for _, client in items if not client.closed),
            return_exceptions=True,
        )
        dead = [pid for pid, client in items if client.closed]
        for pid in dead:
            self.disconnect_client(pid)

    async def broadcast_state(self) -> None:
        await self.broadcast(self.build_state_payload())

    def disconnect_client(self, player_id: str, close_ws: bool = True) -> None:
        client = self.clients.pop(player_id, None)
        if close_ws and client and not client.closed:
            asyncio.create_task(client.close())
        self.fund_requests.pop(player_id, None)
        p = self.players.get(player_id)
        if p:
            p.online = False
            p.last_seen = time.time()
            if self.phase == "betting" and p.bet > 0:
                p.balance += p.bet
                p.bet = 0
                p.temple_id = None
            p.persist()
            if p.bet == 0:
                self.players.pop(player_id, None)
        self.assign_host()

    def add_chat(self, player_id: str, nickname: str, text: str, is_system: bool = False) -> Dict[str, Any]:
        entry = {
            "id": secrets.token_hex(4),
            "player_id": player_id,
            "nickname": nickname,
            "text": text,
            "is_system": is_system,
            "ts": int(time.time()),
        }
        self.chat_log.append(entry)
        if len(self.chat_log) > 60:
            self.chat_log = self.chat_log[-60:]
        return entry


class RoomManager:
    def __init__(self) -> None:
        self.rooms: Dict[str, GameRoom] = {}
        self.rooms["8888"] = GameRoom(
            code="8888",
            name="天字一号殿 · 全服大厅",
            is_public=True,
            is_matchmaking=True,
            betting_sec=20,
            bot_count=8,
            fee_rate=0.05,
            empty_bounty_rate=0.20,
        )

    def start_default_loops(self) -> None:
        for room in self.rooms.values():
            room.ensure_loop_running()

    def total_real_online(self) -> int:
        return sum(r.real_online_count() for r in self.rooms.values())

    def get_room(self, code: str) -> Optional[GameRoom]:
        return self.rooms.get(code.strip())

    def kick_account_from_other_rooms(self, account_id: str, keep_room_code: str, keep_client: WebSocketClient) -> None:
        """防止同一账号跨房双开刷币：若该账号在其他房间在线，自动从旧房间登出并结算落库。"""
        for code, r in list(self.rooms.items()):
            if code == keep_room_code:
                continue
            old_ws = r.clients.get(account_id)
            if old_ws and old_ws is not keep_client:
                r.disconnect_client(account_id, close_ws=True)
                asyncio.create_task(r.broadcast_state())

    def matchmake(self) -> GameRoom:
        candidates = [
            r for r in self.rooms.values()
            if r.is_matchmaking and r.real_online_count() < 24
        ]
        if candidates:
            candidates.sort(key=lambda r: r.real_online_count(), reverse=True)
            return candidates[0]
        return self.create_room(
            name="天字二号殿 · 全服大厅",
            betting_sec=20,
            bot_count=8,
            fee_rate=0.05,
            is_matchmaking=True,
        )

    def create_room(
        self,
        name: str,
        betting_sec: int = 20,
        bot_count: int = 6,
        fee_rate: float = 0.0,
        empty_bounty_rate: float = 0.20,
        is_matchmaking: bool = False,
    ) -> GameRoom:
        for _ in range(100):
            code = f"{random.randint(1000, 9999)}"
            if code not in self.rooms:
                break
        clean_name = (name or "").strip()[:16] or f"好友开黑房 #{code}"
        room = GameRoom(
            code=code,
            name=clean_name,
            is_public=True,
            is_matchmaking=is_matchmaking,
            betting_sec=betting_sec,
            bot_count=bot_count,
            fee_rate=fee_rate,
            empty_bounty_rate=empty_bounty_rate,
        )
        self.rooms[code] = room
        room.ensure_loop_running()
        return room

    def list_rooms_summary(self) -> List[Dict[str, Any]]:
        self.cleanup_empty_rooms()
        result = []
        for r in self.rooms.values():
            result.append({
                "code": r.code,
                "name": r.name,
                "is_matchmaking": r.is_matchmaking,
                "real_online": r.real_online_count(),
                "bot_count": r.bot_count,
                "phase": r.phase,
                "round_num": r.round_num,
                "betting_sec": r.betting_sec,
                "fee_rate": r.fee_rate,
            })
        result.sort(key=lambda x: (not x["is_matchmaking"], -x["real_online"], x["code"]))
        return result

    def cleanup_empty_rooms(self) -> None:
        now = time.time()
        to_remove = [
            code
            for code, room in self.rooms.items()
            if code != "8888"
            and room.real_online_count() == 0
            and (now - room.last_human_activity) > 300
        ]
        for code in to_remove:
            room = self.rooms.pop(code, None)
            if room:
                room.stop_loop()


ROOM_MANAGER = RoomManager()


# ==============================================================================
# WebSocket 消息路由（基于 auth_token 权威鉴权）
# ==============================================================================

async def ws_keepalive_loop(client: WebSocketClient) -> None:
    try:
        while not client.closed:
            await asyncio.sleep(WS_KEEPALIVE_INTERVAL)
            if not client.closed:
                await client.send_ping()
    except asyncio.CancelledError:
        return


async def join_account_to_room(
    client: WebSocketClient,
    room: GameRoom,
    account: Dict[str, Any],
) -> None:
    pid = account["account_id"]

    # 从旧房间平滑切出（保留当前 WebSocket）
    if client.room_code and client.player_id:
        old_room = ROOM_MANAGER.get_room(client.room_code)
        if old_room and old_room.code != room.code:
            old_room.disconnect_client(client.player_id, close_ws=False)
            await old_room.broadcast_state()

    # 踢出该账号在其他房间的重复连接，防止双开刷币
    ROOM_MANAGER.kick_account_from_other_rooms(pid, room.code, client)

    # 重新读取一次最新落库余额（防止切房前刚退还筹码未读到最新值）
    fresh = ACCOUNT_STORE.get_by_id(pid) or account

    old_ws = room.clients.get(pid)
    if old_ws and old_ws is not client:
        await old_ws.send_json({"type": "toast", "level": "warn", "message": "你的账号已在其他标签页或设备登录。"})
        await old_ws.close(1000, "Logged in elsewhere")

    if pid in room.players and not room.players[pid].is_bot:
        p = room.players[pid]
        p.username = fresh["username"]
        p.is_guest = fresh["is_guest"]
        p.nickname = fresh["nickname"]
        p.avatar_idx = fresh["avatar_idx"] % 4
        # 若本局有未结算筹码则保留房间内即时值，否则同步数据库最新余额
        if p.bet == 0:
            p.balance = fresh["balance"]
        p.win_streak = fresh["win_streak"]
        p.max_streak = fresh["max_streak"]
        p.total_profit = fresh["total_profit"]
        p.wins = fresh["wins"]
        p.rounds_played = fresh["rounds_played"]
        p.online = True
        p.last_seen = time.time()
    else:
        p = PlayerState(
            player_id=pid,
            username=fresh["username"],
            is_guest=fresh["is_guest"],
            nickname=fresh["nickname"],
            avatar_idx=fresh["avatar_idx"] % 4,
            is_bot=False,
            balance=fresh["balance"],
            win_streak=fresh["win_streak"],
            max_streak=fresh["max_streak"],
            total_profit=fresh["total_profit"],
            wins=fresh["wins"],
            rounds_played=fresh["rounds_played"],
            online=True,
        )
        room.players[pid] = p

    client.player_id = pid
    client.room_code = room.code
    room.clients[pid] = client
    room.last_human_activity = time.time()
    room.assign_host()
    room.ensure_loop_running()

    if room.phase == "idle":
        room.start_new_round()

    room.add_chat("system", "天机阁", f"道友「{p.nickname}」御剑驾临{room.name}！", is_system=True)
    pub = get_public_url()
    await client.send_json({
        "type": "welcome",
        "player_id": pid,
        "account": fresh,
        "room_code": room.code,
        "public_url": f"{pub}/?room={room.code}" if pub else None,
        "lan_urls": [f"http://{ip}:{PORT}/?room={room.code}" for ip in get_lan_ips()],
    })
    await room.broadcast_state()


async def handle_ws_client(client: WebSocketClient) -> None:
    keepalive_task = asyncio.create_task(ws_keepalive_loop(client))
    try:
        while True:
            msg = await client.recv_json()
            if not isinstance(msg, dict):
                continue
            mtype = msg.get("type")

            if mtype == "ping":
                await client.send_json({"type": "pong", "server_time": time.time()})
                continue

            if mtype == "list_rooms":
                await client.send_json({
                    "type": "rooms_list",
                    "rooms": ROOM_MANAGER.list_rooms_summary(),
                    "global_online": ROOM_MANAGER.total_real_online(),
                    "public_url": get_public_url(),
                })
                continue

            if mtype in ("quick_match", "create_room", "join"):
                token = str(msg.get("auth_token") or "").strip()
                account = ACCOUNT_STORE.get_by_token(token) if token else None
                if not account:
                    await client.send_json({"type": "auth_required", "message": "请先登录或注册账号后再进入神庙。"})
                    continue

                if mtype == "quick_match":
                    room = ROOM_MANAGER.matchmake()
                    await join_account_to_room(client, room, account)
                    continue

                if mtype == "create_room":
                    room = ROOM_MANAGER.create_room(
                        name=str(msg.get("name", "")),
                        betting_sec=int(msg.get("betting_sec", 20)),
                        bot_count=int(msg.get("bot_count", 6)),
                        fee_rate=float(msg.get("fee_rate", 0.0)),
                        empty_bounty_rate=float(msg.get("empty_bounty_rate", 0.20)),
                    )
                    await join_account_to_room(client, room, account)
                    continue

                room_code = str(msg.get("room_code", "8888")).strip() or "8888"
                room = ROOM_MANAGER.get_room(room_code)
                if not room:
                    await client.send_json({"type": "error", "message": f"未找到房间 #{room_code}，已为你切回全服大厅。"})
                    continue
                await join_account_to_room(client, room, account)
                continue

            if not client.room_code or not client.player_id:
                continue
            room = ROOM_MANAGER.get_room(client.room_code)
            if not room:
                continue
            player = room.players.get(client.player_id)
            if not player:
                continue
            room.last_human_activity = time.time()

            if mtype == "sync_account":
                fresh = ACCOUNT_STORE.get_by_id(player.player_id)
                if fresh:
                    player.username = fresh["username"]
                    player.is_guest = fresh["is_guest"]
                    player.nickname = fresh["nickname"]
                    player.avatar_idx = fresh["avatar_idx"] % 4
                    await room.broadcast_state()

            elif mtype == "place_bet":
                if room.phase != "betting":
                    await client.send_json({"type": "toast", "level": "warn", "message": "阵门已锁定，等待本局结算后再支援！"})
                    continue
                temple_id = msg.get("temple_id")
                amount = msg.get("amount")
                if not isinstance(temple_id, int) or temple_id < 0 or temple_id >= len(TEMPLES):
                    continue
                try:
                    amount = int(amount)
                except (TypeError, ValueError):
                    continue
                if amount <= 0:
                    continue

                available = player.balance + player.bet
                if amount > available:
                    amount = available
                if amount <= 0:
                    if room.host_id == player.player_id:
                        await client.send_json({"type": "toast", "level": "warn", "message": "星穹石不足，请点击右上角「房主自充」补充！"})
                    else:
                        await client.send_json({"type": "toast", "level": "warn", "message": "星穹石不足，请点击「向房主申请拨款」！"})
                    continue

                player.balance = available - amount
                player.bet = amount
                player.temple_id = temple_id
                player.persist()
                await room.broadcast_state()

            elif mtype == "withdraw_bet":
                if room.phase != "betting":
                    await client.send_json({"type": "toast", "level": "warn", "message": "阵门已锁，无法撤回！"})
                    continue
                if player.bet > 0 or player.temple_id is not None:
                    player.balance += player.bet
                    player.bet = 0
                    player.temple_id = None
                    player.persist()
                    await room.broadcast_state()

            elif mtype == "request_funds":
                req_amt = max(100, min(50000, int(msg.get("amount") or 1000)))
                if room.host_id == player.player_id:
                    player.balance += req_amt
                    player.persist()
                    room.add_chat("system", "天机阁", f"房主「{player.nickname}」补充了 +{req_amt} 星穹石。", is_system=True)
                    await client.send_json({"type": "toast", "level": "success", "message": f"已为自己补充 +{req_amt} 星穹石！"})
                    await room.broadcast_state()
                    continue

                room.fund_requests[player.player_id] = {
                    "player_id": player.player_id,
                    "nickname": player.nickname,
                    "balance": player.balance,
                    "amount": req_amt,
                    "ts": int(time.time()),
                }
                room.add_chat(
                    "system",
                    "拨款申请",
                    f"「{player.nickname}」星穹石不足（剩余 {player.balance}），正在向房主申请拨款 {req_amt} 星穹石！",
                    is_system=True,
                )
                await client.send_json({"type": "toast", "level": "info", "message": f"已向房主发送 {req_amt} 星穹石拨款申请，等待房主批复！"})
                host_ws = room.clients.get(room.host_id) if room.host_id else None
                if host_ws:
                    await host_ws.send_json({
                        "type": "fund_request_alert",
                        "player_id": player.player_id,
                        "nickname": player.nickname,
                        "amount": req_amt,
                    })
                await room.broadcast_state()

            elif mtype == "grant_funds":
                if room.host_id != player.player_id:
                    await client.send_json({"type": "toast", "level": "warn", "message": "仅房主拥有拨款权限。"})
                    continue
                target_id = str(msg.get("target_id") or "").strip()
                try:
                    amount = int(msg.get("amount") or 0)
                except (TypeError, ValueError):
                    continue
                if amount <= 0 or amount > 100000:
                    await client.send_json({"type": "toast", "level": "warn", "message": "单次拨款金额需在 1 ~ 100000 之间。"})
                    continue
                target = room.players.get(target_id)
                if not target or target.is_bot:
                    await client.send_json({"type": "toast", "level": "warn", "message": "未找到该在线成员。"})
                    continue

                target.balance += amount
                target.persist()
                room.fund_requests.pop(target_id, None)
                room.add_chat(
                    "system",
                    "房主拨款",
                    f"房主「{player.nickname}」向「{target.nickname}」拨款 +{amount} 星穹石！",
                    is_system=True,
                )
                target_ws = room.clients.get(target_id)
                if target_ws and target_ws is not client:
                    await target_ws.send_json({
                        "type": "toast",
                        "level": "success",
                        "message": f"房主已向你拨款 +{amount} 星穹石！快去支援神庙吧！",
                    })
                await client.send_json({
                    "type": "toast",
                    "level": "success",
                    "message": f"已向「{target.nickname}」拨款 +{amount} 星穹石",
                })
                await room.broadcast_state()

            elif mtype == "dismiss_fund_request":
                if room.host_id != player.player_id:
                    continue
                target_id = str(msg.get("target_id") or "").strip()
                if target_id in room.fund_requests:
                    room.fund_requests.pop(target_id, None)
                    await room.broadcast_state()

            elif mtype == "rename":
                new_nick = str(msg.get("nickname") or "").strip()[:12]
                if new_nick:
                    player.nickname = new_nick
                if "avatar_idx" in msg:
                    player.avatar_idx = int(msg["avatar_idx"]) % 4
                player.persist()
                await room.broadcast_state()

            elif mtype == "update_settings":
                if room.host_id != player.player_id:
                    await client.send_json({"type": "toast", "level": "warn", "message": "仅房主可调整房间参数。"})
                    continue
                if "betting_sec" in msg:
                    room.betting_sec = max(10, min(45, int(msg["betting_sec"])))
                if "bot_count" in msg:
                    room.bot_count = max(0, min(18, int(msg["bot_count"])))
                    if room.phase == "betting":
                        room._sync_bots()
                if "fee_rate" in msg:
                    room.fee_rate = max(0.0, min(0.10, round(float(msg["fee_rate"]), 3)))
                if "empty_bounty_rate" in msg:
                    room.empty_bounty_rate = max(0.0, min(0.50, round(float(msg["empty_bounty_rate"]), 3)))
                room.add_chat(
                    "system",
                    "天机阁",
                    f"房主更新规则：倒计时 {room.betting_sec}s · 灵偶 {room.bot_count} 名 · 抽水 {int(round(room.fee_rate * 100))}% · 空房赏金 {int(round(room.empty_bounty_rate * 100))}%",
                    is_system=True,
                )
                await room.broadcast_state()

            elif mtype == "early_lock":
                if room.host_id != player.player_id:
                    await client.send_json({"type": "toast", "level": "warn", "message": "仅房主可提前封阵。"})
                    continue
                if room.phase == "betting":
                    for bot in [p for p in room.players.values() if p.is_bot and p.bet == 0]:
                        affordable = [c for c in (20, 50, 100, 200) if c <= bot.balance]
                        if affordable:
                            stake = random.choice(affordable)
                            bot.balance -= stake
                            bot.bet = stake
                            bot.temple_id = random.randint(0, len(TEMPLES) - 1)
                    room.phase_ends_at = time.time()
                    room.add_chat("system", "天机阁", "房主催动法印，提前封阵！", is_system=True)
                    await room.broadcast_state()

            elif mtype == "chat":
                text = str(msg.get("text") or "").strip()[:MAX_CHAT_LEN]
                if not text:
                    continue
                entry = room.add_chat(player.player_id, player.nickname, text)
                await room.broadcast({"type": "chat", "entry": entry})

            elif mtype == "emote":
                text = str(msg.get("text") or "").strip()[:MAX_EMOTE_LEN]
                if not text:
                    continue
                await room.broadcast({
                    "type": "emote",
                    "player_id": player.player_id,
                    "nickname": player.nickname,
                    "text": text,
                })

    except (WebSocketClosed, json.JSONDecodeError, asyncio.CancelledError):
        pass
    finally:
        keepalive_task.cancel()
        if client.room_code and client.player_id:
            room = ROOM_MANAGER.get_room(client.room_code)
            if room and room.clients.get(client.player_id) is client:
                player = room.players.get(client.player_id)
                nick = player.nickname if player else ""
                room.disconnect_client(client.player_id)
                if nick:
                    room.add_chat("system", "天机阁", f"道友「{nick}」离开了神庙。", is_system=True)
                await room.broadcast_state()
        await client.close()


# ==============================================================================
# 高速 HTTP/1.1 Keep-Alive（GET/HEAD/POST）+ Gzip + WebSocket
# ==============================================================================

def load_static_cached(file_path: Path) -> Tuple[bytes, bytes, str, str]:
    key = str(file_path)
    mtime = file_path.stat().st_mtime
    cached = _STATIC_CACHE.get(key)
    if cached and cached[0] == mtime:
        return cached[1], cached[2], cached[3], cached[4]

    suffix = file_path.suffix.lower()
    mime, _ = mimetypes.guess_type(key)
    if suffix == ".js":
        mime = "application/javascript; charset=utf-8"
    elif suffix == ".css":
        mime = "text/css; charset=utf-8"
    elif suffix == ".html":
        mime = "text/html; charset=utf-8"
    elif suffix == ".webp":
        mime = "image/webp"
    elif suffix == ".png":
        mime = "image/png"
    elif suffix in (".jpg", ".jpeg"):
        mime = "image/jpeg"
    elif mime is None:
        mime = "application/octet-stream"

    is_media = suffix in (".webp", ".png", ".jpg", ".jpeg")
    cache_hdr = "public, max-age=604800, immutable" if is_media else "no-cache"
    raw = file_path.read_bytes()
    gz = b"" if is_media else gzip.compress(raw, compresslevel=6)
    _STATIC_CACHE[key] = (mtime, raw, gz, mime, cache_hdr)
    return raw, gz, mime, cache_hdr


async def send_http_response(
    writer: asyncio.StreamWriter,
    status_code: int,
    status_text: str,
    body: bytes,
    content_type: str = "text/plain; charset=utf-8",
    cache_control: str = "no-cache",
    keep_alive: bool = False,
    is_gzipped: bool = False,
    content_length: Optional[int] = None,
) -> None:
    conn_hdr = "keep-alive" if keep_alive else "close"
    enc_hdr = "Content-Encoding: gzip\r\nVary: Accept-Encoding\r\n" if is_gzipped else ""
    actual_len = len(body) if content_length is None else content_length
    headers = (
        f"HTTP/1.1 {status_code} {status_text}\r\n"
        f"Content-Type: {content_type}\r\n"
        f"{enc_hdr}"
        f"Content-Length: {actual_len}\r\n"
        f"Cache-Control: {cache_control}\r\n"
        f"Access-Control-Allow-Origin: *\r\n"
        f"Access-Control-Allow-Headers: Content-Type\r\n"
        f"Connection: {conn_hdr}\r\n\r\n"
    ).encode("utf-8")
    writer.write(headers + body)
    await writer.drain()


async def send_json_http(
    writer: asyncio.StreamWriter,
    status_code: int,
    payload: Dict[str, Any],
    keep_alive: bool = True,
    is_head: bool = False,
) -> None:
    status_text = {200: "OK", 400: "Bad Request", 401: "Unauthorized", 404: "Not Found"}.get(status_code, "OK")
    raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    await send_http_response(
        writer,
        status_code,
        status_text,
        b"" if is_head else raw,
        "application/json; charset=utf-8",
        "no-cache",
        keep_alive,
        content_length=len(raw),
    )


async def handle_connection(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    peer = writer.get_extra_info("peername")
    peer_ip = peer[0] if peer else ""
    try:
        for _ in range(40):
            try:
                raw_head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout=12.0)
            except Exception:
                break

            head_text = raw_head.decode("iso-8859-1")
            lines = head_text.split("\r\n")
            req_line = lines[0].split(" ")
            if len(req_line) < 2:
                break
            method, target = req_line[0].upper(), req_line[1]
            headers: Dict[str, str] = {}
            for line in lines[1:]:
                if ":" in line:
                    k, v = line.split(":", 1)
                    headers[k.strip().lower()] = v.strip()

            client_ip = headers.get("x-forwarded-for", "").split(",")[0].strip() or peer_ip
            parsed = urlparse(target)
            path = unquote(parsed.path)
            want_keepalive = headers.get("connection", "").lower() != "close"
            accepts_gzip = "gzip" in headers.get("accept-encoding", "").lower()

            if path == "/ws" and headers.get("upgrade", "").lower() == "websocket":
                ws_key = headers.get("sec-websocket-key", "")
                if not ws_key:
                    await send_http_response(writer, 400, "Bad Request", b"Missing Sec-WebSocket-Key")
                    return
                accept_raw = hashlib.sha1((ws_key + WS_MAGIC_GUID).encode("ascii")).digest()
                accept_val = base64.b64encode(accept_raw).decode("ascii")
                handshake = (
                    "HTTP/1.1 101 Switching Protocols\r\n"
                    "Upgrade: websocket\r\n"
                    "Connection: Upgrade\r\n"
                    f"Sec-WebSocket-Accept: {accept_val}\r\n\r\n"
                ).encode("ascii")
                writer.write(handshake)
                await writer.drain()
                client = WebSocketClient(reader, writer, client_ip=client_ip)
                await handle_ws_client(client)
                return

            if method == "OPTIONS":
                await send_http_response(writer, 200, "OK", b"", keep_alive=want_keepalive)
                if not want_keepalive:
                    break
                continue

            # POST 认证接口（注册 / 登录 / 持久化游客 / 游客转正绑定）
            if method == "POST":
                content_len = int(headers.get("content-length", "0") or "0")
                if content_len < 0 or content_len > 32768:
                    await send_json_http(writer, 400, {"ok": False, "error": "请求体过大"}, keep_alive=False)
                    break
                raw_body = await asyncio.wait_for(reader.readexactly(content_len), timeout=8.0) if content_len > 0 else b"{}"
                try:
                    data = json.loads(raw_body.decode("utf-8"))
                except Exception:
                    await send_json_http(writer, 400, {"ok": False, "error": "无效 JSON"}, keep_alive=want_keepalive)
                    continue

                if path == "/api/auth/register":
                    ok, res = ACCOUNT_STORE.register(
                        data.get("username", ""),
                        data.get("password", ""),
                        int(data.get("avatar_idx", 0) or 0),
                        client_ip=client_ip,
                    )
                    if ok:
                        await send_json_http(writer, 200, {"ok": True, "token": res["auth_token"], "account": res}, want_keepalive)
                    else:
                        await send_json_http(writer, 400, {"ok": False, "error": res}, want_keepalive)
                elif path == "/api/auth/login":
                    ok, res = ACCOUNT_STORE.login(data.get("username", ""), data.get("password", ""), client_ip=client_ip)
                    if ok:
                        await send_json_http(writer, 200, {"ok": True, "token": res["auth_token"], "account": res}, want_keepalive)
                    else:
                        await send_json_http(writer, 401, {"ok": False, "error": res}, want_keepalive)
                elif path == "/api/auth/guest":
                    res = ACCOUNT_STORE.create_or_resume_guest(
                        str(data.get("token") or ""),
                        int(data.get("avatar_idx", 0) or 0),
                        client_ip=client_ip,
                    )
                    await send_json_http(writer, 200, {"ok": True, "token": res["auth_token"], "account": res}, want_keepalive)
                elif path == "/api/auth/bind":
                    ok, res = ACCOUNT_STORE.bind_guest(
                        str(data.get("token") or ""),
                        data.get("username", ""),
                        data.get("password", ""),
                    )
                    if ok:
                        await send_json_http(writer, 200, {"ok": True, "token": res["auth_token"], "account": res}, want_keepalive)
                    else:
                        await send_json_http(writer, 400, {"ok": False, "error": res}, want_keepalive)
                else:
                    await send_json_http(writer, 404, {"ok": False, "error": "未知接口"}, want_keepalive)

                if not want_keepalive:
                    break
                continue

            if method not in ("GET", "HEAD"):
                await send_http_response(writer, 405, "Method Not Allowed", b"Method Not Allowed")
                return

            is_head = method == "HEAD"

            if path == "/api/health":
                payload = {
                    "ok": True,
                    "port": PORT,
                    "public_url": get_public_url(),
                    "lan_urls": [f"http://{ip}:{PORT}" for ip in get_lan_ips()],
                    "global_online": ROOM_MANAGER.total_real_online(),
                    "rooms_count": len(ROOM_MANAGER.rooms),
                }
                await send_json_http(writer, 200, payload, want_keepalive, is_head)
                if not want_keepalive:
                    break
                continue

            if path == "/api/auth/me":
                qs = parse_qs(parsed.query)
                token = (qs.get("token") or [""])[0]
                acc = ACCOUNT_STORE.get_by_token(token)
                if acc:
                    await send_json_http(writer, 200, {"ok": True, "account": acc}, want_keepalive, is_head)
                else:
                    await send_json_http(writer, 401, {"ok": False, "error": "登录已失效"}, want_keepalive, is_head)
                if not want_keepalive:
                    break
                continue

            if path == "/api/rooms":
                payload = {
                    "rooms": ROOM_MANAGER.list_rooms_summary(),
                    "global_online": ROOM_MANAGER.total_real_online(),
                    "public_url": get_public_url(),
                }
                await send_json_http(writer, 200, payload, want_keepalive, is_head)
                if not want_keepalive:
                    break
                continue

            rel_path = "index.html" if path in ("/", "") else path.lstrip("/")
            file_path = (WEB_DIR / rel_path).resolve()
            if not file_path.is_relative_to(WEB_DIR.resolve()) or not file_path.is_file():
                await send_http_response(writer, 404, "Not Found", b"" if is_head else b"404 Not Found", keep_alive=want_keepalive, content_length=13)
                if not want_keepalive:
                    break
                continue

            raw, gz, mime, cache_hdr = load_static_cached(file_path)
            if accepts_gzip and gz:
                await send_http_response(writer, 200, "OK", b"" if is_head else gz, mime, cache_hdr, want_keepalive, is_gzipped=True, content_length=len(gz))
            else:
                await send_http_response(writer, 200, "OK", b"" if is_head else raw, mime, cache_hdr, want_keepalive, is_gzipped=False, content_length=len(raw))
            if not want_keepalive:
                break
    except Exception:
        pass
    finally:
        if not writer.is_closing():
            writer.close()


async def main() -> None:
    ROOM_MANAGER.start_default_loops()
    server = await asyncio.start_server(handle_connection, HOST, PORT, reuse_address=(os.name != "nt"))
    lan_ips = get_lan_ips()
    pub = get_public_url()
    print("=" * 64)
    print("  五灵神庙 · 妖魔大逃杀（云端账号持久化联机服务端已启动）")
    print("=" * 64)
    print(f"  账号数据库:    {DB_PATH}")
    if pub:
        print(f"  公网联机地址:  {pub}")
    print(f"  本机访问地址:  http://localhost:{PORT}")
    for ip in lan_ips:
        print(f"  局域网地址:    http://{ip}:{PORT}")
    print("  全服匹配大厅:  #8888 天字一号殿")
    print("  按 Ctrl+C 停止服务")
    print("=" * 64, flush=True)

    async with server:
        await server.serve_forever()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        print("\n服务端已安全停止。")
