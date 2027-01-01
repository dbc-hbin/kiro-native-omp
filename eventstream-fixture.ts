// Test-only encoder for the AWS event-stream frames consumed by stock Kiro.
const textEncoder = new TextEncoder();

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function u32(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value >>> 0, false);
  return out;
}

function encodeHeader(name: string, value: string): Uint8Array {
  const n = textEncoder.encode(name);
  const v = textEncoder.encode(value);
  const length = new Uint8Array(2);
  new DataView(length.buffer).setUint16(0, v.length, false);
  return concat([Uint8Array.of(n.length), n, Uint8Array.of(7), length, v]);
}

export function encodeEventFrame(eventType: string, payload: Record<string, unknown>, messageType = "event"): Uint8Array {
  const headers = concat([
    encodeHeader(":message-type", messageType),
    encodeHeader(messageType === "exception" ? ":exception-type" : ":event-type", eventType),
    encodeHeader(":content-type", "application/json"),
  ]);
  const body = textEncoder.encode(JSON.stringify(payload));
  const prelude = concat([u32(12 + headers.length + body.length + 4), u32(headers.length)]);
  const withoutMessageCrc = concat([prelude, u32(Bun.hash.crc32(prelude)), headers, body]);
  return concat([withoutMessageCrc, u32(Bun.hash.crc32(withoutMessageCrc))]);
}

// Irregular chunk sizes split frames across reads so the decoder's buffering is exercised.
export function framesToChunkedResponse(frames: readonly Uint8Array[]): Response {
  const bytes = concat([...frames]);
  const sizes = [7, 13, 5, 29, 3, 47];
  let offset = 0;
  let index = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) return controller.close();
      const end = Math.min(bytes.length, offset + sizes[index++ % sizes.length]);
      controller.enqueue(bytes.slice(offset, end));
      offset = end;
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "application/vnd.amazon.eventstream" } });
}
