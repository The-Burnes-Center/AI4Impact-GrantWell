/**
 * Shared UI Styles
 *
 * Colors and shadows resolve to the theme tokens in styles/tokens.css, so each
 * deployment's palette applies. Prefer the CSS classes; use these only for
 * inline styles.
 */

export const colors = {
  primary: "var(--gw-color-primary)",
  accent: "var(--gw-color-accent)",
  success: "var(--gw-color-success)",
  error: "var(--gw-color-danger-text)",
  errorLight: "var(--gw-color-danger-light)",
  white: "var(--gw-color-surface)",
  textInverse: "var(--gw-color-text-inverse)",
  background: "var(--gw-color-background)",
  border: "var(--gw-color-border)",
  borderLight: "var(--gw-color-surface-subtle)",
  text: "var(--gw-color-text)",
  textSecondary: "var(--gw-color-text-secondary)",
  heading: "var(--gw-color-heading)",
};

export const typography = {
  fontFamily: "var(--gw-font-family)",
  fontSize: {
    sm: "14px",
    base: "16px",
    lg: "18px",
    "2xl": "24px",
  },
  fontWeight: {
    medium: 500,
    semibold: 600,
    bold: 700,
  },
};

export const spacing = {
  xs: "4px",
  sm: "8px",
  md: "12px",
  lg: "16px",
  xl: "20px",
  "2xl": "24px",
  "3xl": "32px",
};

export const borderRadius = {
  md: "6px",
  lg: "8px",
  full: "9999px",
};

export const shadows = {
  md: "var(--gw-shadow-md)",
};
