import type { ReactNode } from "react";
import { Form } from "react-bootstrap";
import { US_STATES } from "../../../common/states";
import { STATE_SITES } from "../../../common/instance";

interface StateFieldProps {
  id: string;
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
  errorId?: string;
  /** Leave out states with their own GrantWell site: an account here can't be given one. */
  withoutStateSites?: boolean;
  children?: ReactNode;
}

/** The user's state, required on a multi-state deployment: any US state, DC or territory. */
export default function StateField({ id, value, disabled, onChange, errorId, withoutStateSites, children }: StateFieldProps) {
  const helpId = `${id}-help`;
  const states = withoutStateSites ? US_STATES.filter((s) => !STATE_SITES.some((site) => site.state === s.code)) : US_STATES;
  return (
    <Form.Group className="mb-3">
      <Form.Label className="form-label" htmlFor={id}>
        State <span aria-hidden="true">*</span>
      </Form.Label>
      <Form.Select
        id={id}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        disabled={disabled}
        autoComplete="address-level1"
        required
        className="gw-input form-input"
        aria-required="true"
        aria-invalid={errorId ? true : undefined}
        aria-describedby={errorId ? `${errorId} ${helpId}` : helpId}
      >
        <option value="">Select your state</option>
        {states.map((s) => (
          <option key={s.code} value={s.code}>{s.name}</option>
        ))}
      </Form.Select>
      <Form.Text id={helpId} muted>
        Pick your state to see federal grants plus state-specific grants for that state.
      </Form.Text>
      {children}
    </Form.Group>
  );
}
