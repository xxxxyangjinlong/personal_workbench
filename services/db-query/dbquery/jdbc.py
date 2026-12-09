"""驱动类路径解析 + 与 Java JDBC 桥通讯的客户端。"""
import json
import os
import re
import select
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CLASSES = ROOT / "bridge" / "classes"
M2 = Path.home() / ".m2" / "repository"

# 每个类型：single = 取最新版本的一个 jar；multi = 每个模式各取最新
DRIVER_JARS = {
    "mysql": {
        "single": [
            "mysql/mysql-connector-java/*/mysql-connector-java-*.jar",
            "com/mysql/mysql-connector-j/*/mysql-connector-j-*.jar",
        ],
    },
    "dm": {
        "single": [
            "com/dameng/*/*/DmJdbcDriver*.jar",
        ],
    },
    "oracle": {
        "single": [
            "com/oracle/database/jdbc/ojdbc8/*/ojdbc8-*.jar",
            "com/oracle/database/jdbc/ojdbc11/*/ojdbc11-*.jar",
            "com/oracle/ojdbc/*/*.jar",
            "com/oracle/database/jdbc/ojdbc6/*/ojdbc6-*.jar",
        ],
    },
    "postgresql": {
        "single": ["org/postgresql/postgresql/*/postgresql-*.jar"],
    },
    "sqlserver": {
        "single": ["com/microsoft/sqlserver/mssql-jdbc/*/mssql-jdbc-*.jar"],
    },
    "h2": {
        "single": ["com/h2database/h2/*/h2-*.jar"],
    },
    "hive2": {
        "multi": [
            "org/apache/hive/hive-jdbc/*/hive-jdbc-*.jar",
            "org/apache/hive/hive-service/*/hive-service-*.jar",
            "org/apache/hive/hive-common/*/hive-common-*.jar",
            "org/apache/hive/hive-shims/*/hive-shims-*.jar",
            "org/apache/hadoop/hadoop-common/*/hadoop-common-*.jar",
            "org/apache/hadoop/hadoop-auth/*/hadoop-auth-*.jar",
            "org/apache/thrift/libthrift/*/libthrift-*.jar",
        ],
    },
}


def _version_key(path: Path):
    nums = re.findall(r"\d+", path.parent.name)
    return [int(n) for n in nums] or [0]


def _pick(patterns, root=M2):
    jars = []
    for pat in patterns:
        matches = [p for p in root.glob(pat)
                   if "sources" not in p.name and "javadoc" not in p.name]
        if matches:
            matches.sort(key=_version_key)
            jars.append(matches[-1])
    return jars


def resolve_classpath(dbtype, extra=()):
    jars = []
    cfg = DRIVER_JARS.get(dbtype, {})
    if "single" in cfg:
        jars.extend(_pick(cfg["single"]))
    if "multi" in cfg:
        jars.extend(_pick(cfg["multi"]))
    result = [str(CLASSES)]
    result += [str(j) for j in jars]
    result += [str(Path(p).expanduser()) for p in extra]
    return ":".join(result)


def missing_driver(dbtype):
    cfg = DRIVER_JARS.get(dbtype, {})
    if not cfg:
        return True
    if "single" in cfg and not _pick(cfg["single"]):
        return True
    return False


class BridgeError(Exception):
    pass


class Bridge:
    """常驻 Java 进程，保持一个数据库连接，可执行多条查询。"""

    def __init__(self, dbtype, extra_classpath=()):
        if missing_driver(dbtype):
            raise BridgeError(f"未在 ~/.m2 找到 {dbtype} 的 JDBC 驱动，请在 config.json 里配置 extra_classpath")
        classpath = resolve_classpath(dbtype, extra_classpath)
        self.buf = bytearray()
        self.proc = subprocess.Popen(
            ["java", "-cp", classpath, "JdbcBridge"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        )
        self.ping(timeout=10)

    def _send(self, obj):
        data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.proc.stdin.write(str(len(data)).encode("ascii") + b"\n")
        self.proc.stdin.write(data)
        self.proc.stdin.flush()

    def _fill(self, deadline):
        remain = deadline - time.monotonic()
        if remain <= 0:
            self._timeout()
        ready, _, _ = select.select([self.proc.stdout], [], [], remain)
        if not ready:
            self._timeout()
        chunk = os.read(self.proc.stdout.fileno(), 65536)
        if not chunk:
            try:
                err = self.proc.stderr.read().decode("utf-8", "ignore")
            except Exception:  # noqa: BLE001
                err = ""
            raise BridgeError(f"Java 桥异常退出: {err[:500]}")
        self.buf.extend(chunk)

    def _timeout(self):
        try:
            self.proc.kill()
        except Exception:  # noqa: BLE001
            pass
        raise BridgeError("Java 桥响应超时，已终止该连接")

    def _recv(self, timeout=120):
        deadline = time.monotonic() + timeout
        while b"\n" not in self.buf:
            self._fill(deadline)
        idx = self.buf.index(b"\n")
        line = bytes(self.buf[:idx]).strip()
        del self.buf[:idx + 1]
        if not line:
            return self._recv(max(0.1, deadline - time.monotonic()))
        length = int(line)
        while len(self.buf) < length:
            self._fill(deadline)
        payload = bytes(self.buf[:length])
        del self.buf[:length]
        return json.loads(payload.decode("utf-8"))

    def call(self, timeout=120, **kwargs):
        self._send(kwargs)
        resp = self._recv(timeout)
        if not resp.get("ok"):
            raise BridgeError(resp.get("error", "未知错误"))
        return resp

    def ping(self, timeout=3):
        return self.call(action="ping", timeout=timeout)

    def begin(self):
        return self.call(action="begin", timeout=30)

    def commit(self):
        return self.call(action="commit", timeout=30)

    def rollback(self):
        return self.call(action="rollback", timeout=30)

    def connect(self, url, user=None, password=None, driver=None):
        return self.call(action="connect", url=url, user=user, password=password, driver=driver, timeout=20)

    def query(self, sql, max_rows=200):
        return self.call(action="query", sql=sql, maxRows=max_rows, timeout=180)

    def info(self):
        return self.call(action="info", timeout=30)

    def schemas(self):
        return self.call(action="schemas", timeout=60).get("schemas", [])

    def tables(self, schema=None):
        return self.call(action="tables", schema=schema, timeout=60).get("tables", [])

    def columns(self, table, schema=None):
        return self.call(action="columns", table=table, schema=schema, timeout=60).get("columns", [])

    def primaryKeys(self, table, schema=None):
        return self.call(action="primaryKeys", table=table, schema=schema, timeout=60).get("columns", [])

    def close(self):
        try:
            self._send({"action": "close"})
            self._recv(timeout=3)
        except Exception:  # noqa: BLE001
            pass
        finally:
            try:
                self.proc.stdin.close()
            except Exception:  # noqa: BLE001
                pass
            self.proc.terminate()
