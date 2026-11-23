import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect, useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { useFocusTrap } from "./use-focus-trap";

function Dialog({ onClose }: { onClose: () => void }) {
  const ref = useFocusTrap<HTMLDivElement>({ isOpen: true, onEscape: onClose });
  return (
    <div ref={ref} role="dialog" aria-label="Confirm">
      <button onClick={onClose}>Close</button>
    </div>
  );
}

function Harness({ removeTrigger }: { removeTrigger: boolean }) {
  const [open, setOpen] = useState(false);
  const [triggerShown, setTriggerShown] = useState(true);
  return (
    <div role="region" aria-label="List" tabIndex={-1}>
      <div>
        {triggerShown && <button onClick={() => setOpen(true)}>Open</button>}
      </div>
      {open && (
        <Dialog
          onClose={() => {
            setOpen(false);
            if (removeTrigger) setTriggerShown(false);
          }}
        />
      )}
    </div>
  );
}

function Drawer() {
  const ref = useFocusTrap<HTMLDivElement>({ isOpen: true, lockScroll: false });
  const [confirming, setConfirming] = useState(false);
  const [restored, setRestored] = useState(false);
  return (
    <main id="main-content" tabIndex={-1}>
      <div ref={ref} role="dialog" aria-label="Versions">
        <button>First in drawer</button>
        {!restored && <button onClick={() => setConfirming(true)}>Restore</button>}
        {confirming && (
          <Dialog
            onClose={() => {
              setConfirming(false);
              setRestored(true);
            }}
          />
        )}
      </div>
    </main>
  );
}

function MovesFocusOnClose() {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <h1 tabIndex={-1} id="title">Applications</h1>
      <button onClick={() => setOpen(true)}>Open</button>
      {open && (
        <Dialog
          onClose={() => {
            document.getElementById("title")?.focus();
            setOpen(false);
          }}
        />
      )}
    </div>
  );
}

function Form() {
  const ref = useFocusTrap<HTMLDivElement>({ isOpen: true, lockScroll: false });
  return (
    <div ref={ref} role="dialog" aria-label="Add user">
      <button>Close</button>
      <label>
        Email <input />
      </label>
    </div>
  );
}

describe("useFocusTrap", () => {
  it("leaves focus alone when someone is already typing in the dialog before its first focus runs", async () => {
    render(<Form />);
    const field = screen.getByLabelText("Email");
    field.focus();
    await new Promise((r) => setTimeout(r, 150));
    expect(field).toHaveFocus();
  });


  it("returns focus to the element that opened it", async () => {
    render(<Harness removeTrigger={false} />);
    await userEvent.click(screen.getByRole("button", { name: "Open" }));
    await userEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.getByRole("button", { name: "Open" })).toHaveFocus();
  });

  it("falls back to the nearest focusable ancestor when that element is gone", async () => {
    render(<Harness removeTrigger />);
    await userEvent.click(screen.getByRole("button", { name: "Open" }));
    await userEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("button", { name: "Open" })).not.toBeInTheDocument();
    expect(screen.getByRole("region", { name: "List" })).toHaveFocus();
  });

  it("stays inside the dialog beneath when the element that opened it is gone", async () => {
    render(<Drawer />);
    await userEvent.click(screen.getByRole("button", { name: "Restore" }));
    await userEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.getByRole("button", { name: "First in drawer" })).toHaveFocus();
  });

  it("keeps focus where the page moved it while closing", async () => {
    render(<MovesFocusOnClose />);
    await userEvent.click(screen.getByRole("button", { name: "Open" }));
    await userEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.getByRole("heading", { name: "Applications" })).toHaveFocus();
  });

  it("does not scroll the page when it returns focus to the main content", async () => {
    function Page() {
      const [open, setOpen] = useState(false);
      useEffect(() => {
        document.getElementById("main-content")?.focus();
        setOpen(true);
      }, []);
      return <main id="main-content" tabIndex={-1}>{open && <Dialog onClose={() => setOpen(false)} />}</main>;
    }
    render(<Page />);
    const main = screen.getByRole("main");
    const focus = vi.spyOn(main, "focus");
    await userEvent.click(await screen.findByRole("button", { name: "Close" }));
    expect(main).toHaveFocus();
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
  });

  it("makes the page behind inert while open, except live regions and scrims", async () => {
    function Page() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <nav>
            <a href="/home">Home</a>
            <div role="status">Saved</div>
          </nav>
          <div data-testid="scrim" aria-hidden="true" />
          <main>
            <button onClick={() => setOpen(true)}>Open</button>
            {open && <Dialog onClose={() => setOpen(false)} />}
          </main>
        </>
      );
    }
    render(<Page />);
    const open = screen.getByRole("button", { name: "Open" });
    await userEvent.click(open);
    expect(screen.getByRole("link", { name: "Home", hidden: true })).toHaveAttribute("inert");
    expect(open).toHaveAttribute("inert");
    expect(screen.getByText("Saved")).not.toHaveAttribute("inert");
    expect(screen.getByText("Saved").closest("nav")).not.toHaveAttribute("inert");
    expect(screen.getByTestId("scrim")).not.toHaveAttribute("inert");
    expect(screen.getByRole("dialog")).not.toHaveAttribute("inert");

    await userEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(document.querySelectorAll("[inert]")).toHaveLength(0);
    expect(open).toHaveFocus();
  });

  it("leaves inert alone that it did not set", async () => {
    function Page() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <div data-testid="already" ref={(el) => el?.setAttribute("inert", "")} />
          <button onClick={() => setOpen(true)}>Open</button>
          {open && <Dialog onClose={() => setOpen(false)} />}
        </>
      );
    }
    render(<Page />);
    await userEvent.click(screen.getByRole("button", { name: "Open" }));
    await userEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.getByTestId("already")).toHaveAttribute("inert");
  });
});
