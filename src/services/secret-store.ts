// Small async storage shim for values that must not sit in the main config
// blob: Cashu proofs and Routstr bearer tokens are bearer money / bearer keys.
//
// On native we use Capacitor Preferences (app-private SharedPreferences).
// On web we fall back to localStorage. Neither is hardware-backed encryption;
// keep balances small and treat this as a stepping stone to a Keystore-backed
// store. Never log the values read through this module.

import { Preferences } from "@capacitor/preferences";
import { isNative } from "../utils/platform";

export async function getSecret(key: string): Promise<string | null> {
  try {
    if (isNative) {
      const { value } = await Preferences.get({ key });
      return value;
    }
    return localStorage.getItem(key);
  } catch (error) {
    console.warn(`[secret-store] failed to read ${key}`, error);
    return null;
  }
}

export async function setSecret(key: string, value: string): Promise<void> {
  try {
    if (isNative) {
      await Preferences.set({ key, value });
      return;
    }
    localStorage.setItem(key, value);
  } catch (error) {
    console.warn(`[secret-store] failed to write ${key}`, error);
    throw error;
  }
}

export async function removeSecret(key: string): Promise<void> {
  try {
    if (isNative) {
      await Preferences.remove({ key });
      return;
    }
    localStorage.removeItem(key);
  } catch (error) {
    console.warn(`[secret-store] failed to remove ${key}`, error);
  }
}
