import { describe, expect, it, vi } from "vitest";
import { consumeEventStream } from "./api";

function responseWithStream(text: string): Response {
  return new Response(text, { headers: { "Content-Type": "text/event-stream" } });
}

describe("consumeEventStream", () => {
  it("rejects a clean EOF that arrives before the terminal event", async () => {
    const onToken = vi.fn();
    const onDone = vi.fn();

    await expect(consumeEventStream(
      responseWithStream('event: token\ndata: {"content":"partial"}\n\n'),
      { onToken, onDone },
    )).rejects.toThrow("回复连接提前结束");
    expect(onToken).toHaveBeenCalledWith("partial");
    expect(onDone).not.toHaveBeenCalled();
  });

  it("accepts a done event as the successful terminal event", async () => {
    const onToken = vi.fn();
    const onDone = vi.fn();

    await expect(consumeEventStream(
      responseWithStream(
        'event: token\ndata: {"content":"answer"}\n\n' +
        'event: done\ndata: {"message_id":"message-1","content":"answer"}\n\n',
      ),
      { onToken, onDone },
    )).resolves.toBeUndefined();
    expect(onToken).toHaveBeenCalledWith("answer");
    expect(onDone).toHaveBeenCalledWith("message-1");
  });
});
