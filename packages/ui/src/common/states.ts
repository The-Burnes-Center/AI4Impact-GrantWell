import { SINGLE_STATE, SUPPORTED_STATES, US_STATES } from "./instance";

export { SINGLE_STATE, SUPPORTED_STATES, US_STATES };

/** Full name for any US state code, or undefined. */
export function stateNameFromCode(code: string): string | undefined {
  return (SUPPORTED_STATES.find((s) => s.code === code) ?? US_STATES.find((s) => s.code === code))?.name;
}

export const isSupportedState = (code: string) => SUPPORTED_STATES.some((s) => s.code === code);
