import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const { mockApi } = vi.hoisted(() => ({ mockApi: {} as Record<string, ReturnType<typeof vi.fn>> }));
vi.mock("../api-client", async (orig) => {
  const actual = await orig<typeof import("../api-client")>();
  return { ...actual, api: mockApi };
});

import { DataScreen } from "./DataScreen";

beforeEach(() => {
  for (const k of Object.keys(mockApi)) delete mockApi[k];
});

const version = (extra: Record<string, unknown> = {}) => ({
  version: "0.41.0",
  git_sha: "abc1234",
  schema_migration: "0007_audit_log",
  ...extra,
});

/**
 * Increment 41 (docs/INCREMENT_41_CONTRACTS.md §2/§7) — the "include
 * credentials" export opt-in is not offered when GET /api/version reports
 * `production: true` (the server refuses it with 403 there anyway).
 */
describe("DataScreen — credentials export option", () => {
  it("offers the option when the server is not in production mode", async () => {
    mockApi.getVersion = vi.fn().mockResolvedValue(version({ production: false }));
    render(<DataScreen onImported={() => {}} />);
    await waitFor(() => expect(mockApi.getVersion).toHaveBeenCalled());
    expect(screen.getByTestId("reveal-export-credentials")).toBeInTheDocument();
  });

  it("treats a missing `production` field (older API) as not production", async () => {
    mockApi.getVersion = vi.fn().mockResolvedValue(version());
    render(<DataScreen onImported={() => {}} />);
    await waitFor(() => expect(mockApi.getVersion).toHaveBeenCalled());
    expect(screen.getByTestId("reveal-export-credentials")).toBeInTheDocument();
  });

  it("keeps the option when /api/version fails", async () => {
    mockApi.getVersion = vi.fn().mockRejectedValue(new Error("boom"));
    render(<DataScreen onImported={() => {}} />);
    await waitFor(() => expect(mockApi.getVersion).toHaveBeenCalled());
    expect(screen.getByTestId("reveal-export-credentials")).toBeInTheDocument();
  });

  it("hides the option in production mode but keeps the plain export", async () => {
    const user = userEvent.setup();
    mockApi.getVersion = vi.fn().mockResolvedValue(version({ production: true }));
    mockApi.exportData = vi.fn().mockResolvedValue(undefined);
    render(<DataScreen onImported={() => {}} />);

    await waitFor(() => expect(screen.queryByTestId("reveal-export-credentials")).not.toBeInTheDocument());
    expect(screen.queryByTestId("export-with-credentials-button")).not.toBeInTheDocument();

    await user.click(screen.getByTestId("export-button"));
    expect(mockApi.exportData).toHaveBeenCalledWith(false);
  });
});
