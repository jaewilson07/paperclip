// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { HermesGatewayConfigFields } from "./config-fields";
import type { AdapterConfigFieldsProps } from "../types";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function renderFields(overrides: Partial<AdapterConfigFieldsProps> = {}) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const mark = vi.fn();
  const set = vi.fn();
  const props: AdapterConfigFieldsProps = {
    mode: "edit",
    isCreate: false,
    adapterType: "hermes_gateway",
    values: null,
    set: null,
    config: {},
    eff: (_group, _field, original) => original,
    mark,
    models: [],
    ...overrides,
  };

  act(() => {
    root.render(
      <TooltipProvider>
        <HermesGatewayConfigFields {...props} />
      </TooltipProvider>,
    );
  });

  return { container, root, mark, set };
}

describe("HermesGatewayConfigFields", () => {
  const roots: Root[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) {
      act(() => root.unmount());
    }
    document.body.innerHTML = "";
  });

  it("shows the gateway URL and runtime fields in edit mode", () => {
    const result = renderFields({
      config: {
        apiBaseUrl: "http://127.0.0.1:8642",
        apiKey: { type: "secret_ref", secretId: "11111111-1111-4111-8111-111111111111", version: "latest" },
        paperclipApiUrl: "http://127.0.0.1:3100",
        sessionKeyStrategy: "issue",
      },
    });
    roots.push(result.root);

    const text = result.container.textContent ?? "";
    expect(text).toContain("API base URL");
    expect(text).toContain("API key");
    expect(text).toContain("Paperclip API URL");
    expect(text).toContain("Session key strategy");
    expect(text).toContain("Timeout seconds");
    expect(text).toContain("Event reconnect ms");
    expect(text).toContain("Dangerously allow remote HTTP");
    expect(text).toContain("Extra headers");
    expect(text).toContain("Instructions");

    const urlInput = result.container.querySelector<HTMLInputElement>('input[value="http://127.0.0.1:8642"]');
    expect(urlInput).toBeTruthy();

    const apiKeyInput = Array.from(result.container.querySelectorAll<HTMLInputElement>('input[type="password"]'))
      .find((input) => input.placeholder.includes("Stored secret"));
    expect(apiKeyInput).toBeTruthy();

    expect(result.container.querySelector('button[aria-label="Show API key"]')).toBeTruthy();
  });

  it("reads and writes model/provider inside payloadTemplate", () => {
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    const modelResult = renderFields({
      config: {
        payloadTemplate: { input: "wake up", model: "house", provider: "custom", trace: "keep-me" },
      },
    });
    roots.push(modelResult.root);

    const modelInput = modelResult.container.querySelector<HTMLInputElement>('input[placeholder="house"]');
    const providerInput = modelResult.container.querySelector<HTMLInputElement>('input[placeholder="custom"]');
    expect(modelInput?.value).toBe("house");
    expect(providerInput?.value).toBe("custom");

    act(() => {
      setValue.call(modelInput, "gateway/qwen4-35b-a3b");
      modelInput!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(modelResult.mark).toHaveBeenLastCalledWith("adapterConfig", "payloadTemplate", {
      input: "wake up",
      model: "gateway/qwen4-35b-a3b",
      provider: "custom",
      trace: "keep-me",
    });

    const providerResult = renderFields({
      config: {
        payloadTemplate: { input: "wake up", model: "house", provider: "custom", trace: "keep-me" },
      },
    });
    roots.push(providerResult.root);
    const providerInput2 = providerResult.container.querySelector<HTMLInputElement>('input[placeholder="custom"]');
    act(() => {
      setValue.call(providerInput2, "nous");
      providerInput2!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(providerResult.mark).toHaveBeenLastCalledWith("adapterConfig", "payloadTemplate", {
      input: "wake up",
      model: "house",
      provider: "nous",
      trace: "keep-me",
    });
  });
});
