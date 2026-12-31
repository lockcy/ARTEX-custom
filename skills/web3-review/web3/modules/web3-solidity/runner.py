import os
import resource
import sys

# Apply to this process and all Slither/solc descendants before exec.
resource.setrlimit(resource.RLIMIT_AS, (1024 * 1024 * 1024,) * 2)
resource.setrlimit(resource.RLIMIT_CPU, (25, 25))
resource.setrlimit(resource.RLIMIT_NPROC, (32, 32))
resource.setrlimit(resource.RLIMIT_FSIZE, (4 * 1024 * 1024,) * 2)
resource.setrlimit(resource.RLIMIT_NOFILE, (64, 64))
source = sys.stdin.buffer.read(128 * 1024 + 1)
if len(source) > 128 * 1024:
    sys.exit(2)
with open('/tmp/Input.sol', 'xb') as f:
    f.write(source)
os.execv('/opt/toolchains/slither-0.11.6/bin/python', [
    '/opt/toolchains/slither-0.11.6/bin/python', '-I', '-m', 'slither',
    '/tmp/Input.sol', '--solc', '/opt/toolchains/solc-0.8.30/solc', '--json', '-'
])
