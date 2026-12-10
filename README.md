# proxyprobe

[![CI](https://github.com/WLarp1/proxyprobe/actions/workflows/ci.yml/badge.svg)](https://github.com/WLarp1/proxyprobe/actions/workflows/ci.yml)
![node](https://img.shields.io/badge/node-%E2%89%A520-339933?logo=node.js&logoColor=white)
![dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)
![license](https://img.shields.io/badge/license-MIT-blue)

Check a list of proxies in seconds: which ones work, how fast they are, and which IP and country each one actually exits from.

```
$ proxyprobe proxies.txt --slow 800 -o working.txt
           MS  PROXY                 EXIT IP          LOC  DC
OK        212  203.0.113.14:8080     203.0.113.14     US   IAD (static)
OK        236  203.0.113.15:8080     203.0.113.15     US   IAD (static)
OK        301  gw.example.net:5555   198.51.100.77    US   ORD
SLOW      944  gw.example.net:5555   198.51.100.21    US   DFW
AUTH       88  203.0.113.40:8080     username or password rejected
TIMEOUT 10000  192.0.2.9:3128        no answer in 10000 ms

4/6 working (67%) in 10.0s
  latency   p50 236 ms · p90 944 ms · fastest 212 ms · slowest 944 ms
  exits     4 unique IPs · 2 static · US
  failures  1 AUTH · 1 TIMEOUT
            AUTH         username or password rejected
            TIMEOUT      no answer before the timeout
wrote 3 working proxies to working.txt
```

*(example output, documentation IP ranges)*

## Why

Most proxy checkers only tell you "alive" or "dead". When a list stops working you want to know **why**: a wrong password, a plan that ran out of data, a port that's closed, or a proxy that's up but too slow to be useful. proxyprobe tunnels a real HTTPS request through every proxy, times each step, and gives every failure a short, countable reason.

- **HTTP and SOCKS5**, with or without a username and password
- **Reads every common line format**, mixed in one file (see below)
- **Exit IP, country and data centre** for every working proxy, and it flags **static** proxies (exit IP = proxy IP) and **shared exits** (several lines leaving from one IP)
- **Clear failure reasons**: `AUTH`, `PAYMENT` (402, plan out of data), `TIMEOUT`, `REFUSED`, `DNS`, `TLS` and more
- **Fast**: 50 checks at once by default, each with its own timeout
- **Filters and converts**: write only the working (and not-slow) proxies to a file, fastest first, in the format your tool wants
- **JSON and CSV output** for scripts and spreadsheets
- **Never prints credentials.** Reports only ever show `host:port`
- **Zero dependencies.** Just Node.js, `net` and `tls`

## Install

Requires Node.js 20 or newer.

```sh
# run once, without installing
npx github:WLarp1/proxyprobe proxies.txt

# or install the command
npm install -g github:WLarp1/proxyprobe
```

## Usage

```sh
proxyprobe proxies.txt                      # check a file
cat a.txt b.txt | proxyprobe                # or pipe lines in
proxyprobe proxies.txt -c 200 -t 5000       # 200 at once, 5 s timeout
proxyprobe proxies.txt --slow 800 -o fast.txt --format hostport
proxyprobe socks.txt -p socks5              # lines without a scheme are SOCKS5
proxyprobe proxies.txt --json > report.json
```

| Option | Default | |
|---|---|---|
| `-c, --concurrency <n>` | `50` | proxies checked at once |
| `-t, --timeout <ms>` | `10000` | give up on one proxy after this |
| `-p, --protocol <p>` | `http` | for lines without a scheme: `http` or `socks5` |
| `--target <url>` | Cloudflare trace | what to fetch through each proxy |
| `--slow <ms>` | | mark slower proxies as `SLOW` and leave them out of `--out` |
| `-o, --out <file>` | | write the working proxies, fastest first |
| `--format <f>` | `raw` | line format for `--out`: `raw`, `hostport` or `url` |
| `--json` / `--csv` | | machine-readable output |
| `-q, --quiet` | | summary only |
| `--no-color` | | plain output (`NO_COLOR` is honoured too) |

Exit code is `0` if at least one proxy works, `1` if none do, and `2` on bad usage, so it drops straight into scripts and CI.

### Line formats

All of these mean the same proxy, and one file can mix them. Blank lines and `# comments` are skipped; a line that can't be read is reported with its line number instead of being silently ignored.

```
203.0.113.7:8080:alice:s3cret
alice:s3cret:203.0.113.7:8080
alice:s3cret@203.0.113.7:8080
203.0.113.7:8080@alice:s3cret
http://alice:s3cret@203.0.113.7:8080
socks5://alice:s3cret@203.0.113.7:1080
203.0.113.7:8080
```

Passwords may contain `:`, and long rotating-pool usernames such as `pool-res-country-us-session-123-ttl-30` are kept intact.

## How it works

For each proxy:

1. Open a TCP connection to the proxy (`connect`)
2. Ask it for a tunnel to the target: an HTTP `CONNECT`, or a SOCKS5 handshake with username/password auth per RFC 1929 (`tunnel`)
3. Run TLS through the tunnel to the target (`tls`)
4. Send a `GET` and read the response (`firstByte`, `total`)

`--json` includes each of those timings, so you can see whether a slow proxy is slow to connect, slow to open the tunnel, or slow upstream.

The default target is Cloudflare's [`/cdn-cgi/trace`](https://www.cloudflare.com/cdn-cgi/trace): a few hundred bytes, answered from the nearest data centre, reporting the IP it saw, its country and the data centre (`colo`). Any endpoint that returns the caller's IP works with `--target`: plain text, `key=value`, or JSON with an `ip`, `origin` or `query` field.

## Development

```sh
npm test
```

The tests run real sockets against a local HTTP `CONNECT` proxy, a local SOCKS5 proxy and a local target, all on `127.0.0.1`, so they need no network access. CI runs them on Linux, macOS and Windows with Node 20, 22 and 24.

## License

MIT
