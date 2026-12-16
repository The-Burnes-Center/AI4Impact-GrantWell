import { STORAGE_KEYS } from "../storage-keys";

const THEME_STORAGE_NAME = STORAGE_KEYS.theme;

export type ThemeMode = "light" | "dark";

export abstract class StorageHelper {
  static getTheme(): ThemeMode {
    const value = localStorage.getItem(THEME_STORAGE_NAME) ?? "light";
    const theme = value === "dark" ? "dark" : "light";

    return theme;
  }

  static applyTheme(theme: ThemeMode) {
    localStorage.setItem(THEME_STORAGE_NAME, theme);

    document.documentElement.style.setProperty(
      "--app-color-scheme",
      theme === "dark" ? "dark" : "light"
    );

    // Apply Bootstrap dark mode if needed
    if (theme === "dark") {
      document.documentElement.setAttribute("data-bs-theme", "dark");
    } else {
      document.documentElement.removeAttribute("data-bs-theme");
    }

    return theme;
  }
}
