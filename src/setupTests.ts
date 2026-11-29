import { webcrypto } from "node:crypto";
import { TextDecoder, TextEncoder } from "util";
import "@testing-library/jest-dom";

Object.assign(globalThis, { TextDecoder, TextEncoder });

// jsdom does not always expose Web Crypto; @noble/ciphers needs getRandomValues.
if (!globalThis.crypto || typeof globalThis.crypto.getRandomValues !== "function") {
  Object.defineProperty(globalThis, "crypto", {
    value: webcrypto,
    configurable: true,
  });
}

window.matchMedia = function matchMedia(query: string): MediaQueryList {
  return {
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  } as MediaQueryList;
};
