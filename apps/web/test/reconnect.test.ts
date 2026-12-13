import { afterEach, expect, it, vi } from "vitest";
import { RX_UUID, TX_UUID } from "@coredrive/companion";
import { BluetoothTransport } from "../src/lib/ble.js";

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it.each([2, 6])("includes failed handshakes in the retry budget (%i)", async (failures) => {
  vi.useFakeTimers();
  const tx = Object.assign(new EventTarget(), { uuid: TX_UUID, startNotifications: async () => {} });
  const service = { getCharacteristics: async () => [tx, { uuid: RX_UUID }] };
  const gatt = { connected: true, connect: async () => {
    gatt.connected = true;
    return { getPrimaryService: async () => service };
  }, disconnect: () => { gatt.connected = false; } };
  const device = Object.assign(new EventTarget(), { gatt });
  vi.stubGlobal("navigator", { bluetooth: { requestDevice: async () => device } });
  const ble = new BluetoothTransport();
  let attempts = 0;
  const failed = vi.fn();
  ble.onReconnectFailed(failed);
  ble.onReconnect(async () => { if (++attempts <= failures) throw new Error("APP_START failed"); });
  await ble.connect();
  gatt.connected = false;
  device.dispatchEvent(new Event("gattserverdisconnected"));
  await vi.runAllTimersAsync();
  expect(attempts).toBe(Math.min(failures + 1, 5));
  expect(failed).toHaveBeenCalledTimes(failures >= 5 ? 1 : 0);
  expect(gatt.connected).toBe(failures < 5);
});
