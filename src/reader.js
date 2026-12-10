/**
 * A small buffered reader over a socket.
 *
 * Proxy handshakes need "read exactly N bytes" (SOCKS) and "read until \r\n\r\n" (HTTP
 * CONNECT), and then the same socket has to be handed, untouched, to TLS. Async iteration
 * can't do that last part — breaking out of `for await` destroys the stream — so this keeps
 * its own buffer and can detach cleanly, returning any bytes it read ahead.
 */
export class SocketReader {
  #socket;
  #buf = Buffer.alloc(0);
  #ended = false;
  #error = null;
  #wake = null;
  #listeners;

  constructor(socket) {
    this.#socket = socket;
    this.#listeners = {
      data: (chunk) => {
        this.#buf = this.#buf.length ? Buffer.concat([this.#buf, chunk]) : chunk;
        this.#notify();
      },
      end: () => {
        this.#ended = true;
        this.#notify();
      },
      close: () => {
        this.#ended = true;
        this.#notify();
      },
      error: (err) => {
        this.#error = err;
        this.#notify();
      },
    };
    for (const [event, fn] of Object.entries(this.#listeners)) socket.on(event, fn);
    socket.resume();
  }

  #notify() {
    const wake = this.#wake;
    this.#wake = null;
    wake?.();
  }

  async #more() {
    if (this.#error) throw this.#error;
    if (this.#ended) return false;
    await new Promise((resolve) => (this.#wake = resolve));
    if (this.#error) throw this.#error;
    return true;
  }

  #take(n) {
    const out = this.#buf.subarray(0, n);
    this.#buf = this.#buf.subarray(n);
    return out;
  }

  /** Exactly n bytes, or throws if the peer hangs up first. */
  async read(n) {
    while (this.#buf.length < n) {
      if (!(await this.#more())) throw closed();
    }
    return this.#take(n);
  }

  /** Everything up to (not including) the delimiter; the delimiter is consumed. */
  async readUntil(delimiter, limit = 64 * 1024) {
    for (;;) {
      const i = this.#buf.indexOf(delimiter);
      if (i !== -1) {
        const out = this.#take(i);
        this.#take(delimiter.length);
        return out;
      }
      if (this.#buf.length > limit) {
        const e = new Error(`no "${JSON.stringify(delimiter)}" within ${limit} bytes`);
        e.code = "BAD_RESPONSE";
        throw e;
      }
      if (!(await this.#more())) throw closed();
    }
  }

  /** Everything until the peer closes. */
  async readToEnd(limit = 1024 * 1024) {
    while (await this.#more()) {
      if (this.#buf.length > limit) break;
    }
    return this.#take(this.#buf.length);
  }

  /** Stop reading and give the socket back, with any read-ahead bytes pushed back into it. */
  detach() {
    for (const [event, fn] of Object.entries(this.#listeners)) this.#socket.off(event, fn);
    this.#socket.pause();
    if (this.#buf.length) this.#socket.unshift(this.#take(this.#buf.length));
    return this.#socket;
  }
}

function closed() {
  const e = new Error("connection closed early");
  e.code = "CLOSED";
  return e;
}
