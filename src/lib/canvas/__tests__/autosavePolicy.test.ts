import { describe, expect, it } from "vitest";
import {
  AUTOSAVE_BASE_DELAY_MS,
  AUTOSAVE_MAX_DELAY_MS,
  getAutosaveDelayMs,
  isPermanentSaveFailure,
} from "@/lib/canvas/autosavePolicy";

describe("getAutosaveDelayMs", () => {
  it("backs off exponentially from base delay and caps at max delay", () => {
    expect(getAutosaveDelayMs(0)).toBe(AUTOSAVE_BASE_DELAY_MS);
    expect(getAutosaveDelayMs(-1)).toBe(AUTOSAVE_BASE_DELAY_MS);
    expect(getAutosaveDelayMs(1)).toBe(10_000);
    expect(getAutosaveDelayMs(2)).toBe(20_000);
    expect(getAutosaveDelayMs(3)).toBe(40_000);
    expect(getAutosaveDelayMs(4)).toBe(AUTOSAVE_MAX_DELAY_MS);
    expect(getAutosaveDelayMs(10)).toBe(AUTOSAVE_MAX_DELAY_MS);
  });
});

describe("isPermanentSaveFailure", () => {
  it.each([
    { label: "HTTP 400 via arg", error: { message: "Bad request" }, status: 400, expected: true },
    { label: "HTTP 401 via error.status", error: { status: 401 }, status: undefined, expected: true },
    { label: "HTTP 403 via error.statusCode", error: { statusCode: 403 }, status: undefined, expected: true },
    { label: "HTTP 404 via arg", error: {}, status: 404, expected: true },
    { label: "HTTP 422 via arg", error: {}, status: 422, expected: true },
    { label: "HTTP 408 Request Timeout is transient", error: { code: "408" }, status: 408, expected: false },
    { label: "HTTP 429 Rate Limit is transient", error: { status: 429 }, status: undefined, expected: false },
    { label: "HTTP 503 is transient", error: {}, status: 503, expected: false },
    { label: "explicit 5xx ignores permanent-looking code", error: { code: "42501" }, status: 500, expected: false },
    { label: "explicit 502 ignores 4xx-like string code", error: { code: "400" }, status: 502, expected: false },
    { label: "code 408 without status is transient", error: { code: "408" }, status: undefined, expected: false },
    { label: "code 429 without status is transient", error: { code: "429" }, status: undefined, expected: false },
    { label: "code 403 without status is permanent", error: { code: "403" }, status: undefined, expected: true },
    { label: "PG RLS code 42501 without status is permanent", error: { code: "42501" }, status: undefined, expected: true },
    { label: "PGRST116 (406) without status is permanent", error: { code: "PGRST116" }, status: undefined, expected: true },
    { label: "PGRST301 (401 invalid JWT) without status is permanent", error: { code: "PGRST301" }, status: undefined, expected: true },
    { label: "PGRST121 (500 invalid error JSON) without status is transient", error: { code: "PGRST121" }, status: undefined, expected: false },
    { label: "PGRST300 (500 missing JWT secret) without status is transient", error: { code: "PGRST300" }, status: undefined, expected: false },
    { label: "PGRST111 (500 invalid response headers) without status is transient", error: { code: "PGRST111" }, status: undefined, expected: false },
    { label: "PGRST201 (300 ambiguous embed) without status is permanent", error: { code: "PGRST201" }, status: undefined, expected: true },
    { label: "PGRST201 with HTTP 300 status is permanent", error: { code: "PGRST201" }, status: 300, expected: true },
    { label: "PGRST203 (300 ambiguous function) without status is permanent", error: { code: "PGRST203" }, status: undefined, expected: true },
    { label: "PGRST203 with error.status 300 is permanent", error: { code: "PGRST203", status: 300 }, status: undefined, expected: true },
    { label: "unknown PGRST999 without status is transient", error: { code: "PGRST999" }, status: undefined, expected: false },
    { label: "null error without status is transient", error: null, status: undefined, expected: false },
  ])("classifies $label -> permanent=$expected", ({ error, status, expected }) => {
    expect(isPermanentSaveFailure(error, status)).toBe(expected);
  });
});
