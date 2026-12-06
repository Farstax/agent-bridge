import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { EVENT_RECEIPT_CORRELATION_PREFIX } from "../src/interactiveIngress.js";
import { settleQueueCorrelation } from "../src/queueDisposition.js";

describe("uncertain queue dispositions", () => {
  let db: ReturnType<typeof openDb>;
  beforeEach(() => { db = openDb(":memory:"); });
  afterEach(() => { db.close(); });

  it("retains the accepted event payload when a submitted acknowledgement is uncertain", () => {
    const payload = JSON.stringify({ text: "do not lose this instruction" });
    const receipt = db.createEventReceipt({ event_id: "evt", source: "telegram", event_kind: "message",
      idempotency_key: "telegram:evt", received_at: new Date().toISOString(), occurred_at: new Date().toISOString(),
      payload_json: payload, authority_scope: "telegram" });
    db.claimEventReceiptDispatch(receipt.id);

    settleQueueCorrelation(db, `${EVENT_RECEIPT_CORRELATION_PREFIX}${receipt.id}`, {
      status: "uncertain", reason: "steering_unconfirmed", prompt: "do not lose this instruction",
    });

    expect(db.getEventReceiptByIdempotencyKey("telegram:evt")).toMatchObject({ status: "ambiguous", payload_json: payload, error_class: "steering_unconfirmed" });
  });
});
