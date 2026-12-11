# pyright: reportUnusedParameter=false, reportUnusedVariable=false, reportUnreachable=false
# reportSysPathMutation: real-world origin -- agents patching `sys.path.insert(0, ...)` so a script can import
# a sibling module, instead of making it a real package and running it with `uv run` / `uvx`.
import site
import sys
import sys as system
from site import addsitedir

sys.path.insert(0, "/tmp")  # E: reportSysPathMutation
sys.path.append("/tmp")  # E: reportSysPathMutation
sys.path.extend(["/tmp"])  # E: reportSysPathMutation
sys.path[0] = "/tmp"  # E: reportSysPathMutation
sys.path += ["/tmp"]  # E: reportSysPathMutation
sys.path = ["/tmp"]  # E: reportSysPathMutation
system.path.insert(0, "/tmp")  # E: reportSysPathMutation
site.addsitedir("/tmp")  # E: reportSysPathMutation
addsitedir("/tmp")  # E: reportSysPathMutation

# reading sys.path, and editing other lists, is fine
first = sys.path[0]
paths = list(sys.path)
paths.insert(0, "/tmp")
paths.append(first)
