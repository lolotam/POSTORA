import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it } from "vitest";
import { UserUsagePopover } from "../UserUsagePopover";

it("keeps usage collapsed and opens only the chosen user's four counts", () => {
  render(<>
    <UserUsagePopover email="a@example.org" accounts="1/3" monthlyPosts="2/10" dailyPosts="0/1" dailyUploads="0/5" />
    <UserUsagePopover email="b@example.org" accounts="2/3" monthlyPosts="—/inherit" dailyPosts="—/∞" dailyUploads="1/5" />
  </>);
  expect(screen.queryByText("Social accounts")).toBeNull();
  const trigger = screen.getByRole("button", { name: "View usage for b@example.org" });
  fireEvent.click(trigger);
  const panel = within(screen.getByRole("dialog", { name: "Usage for b@example.org" }));
  expect(panel.getAllByRole("definition").map(item => item.textContent)).toEqual(["2/3", "—/inherit", "—/∞", "1/5"]);
  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(trigger);
  fireEvent.click(trigger);
  expect(screen.queryByRole("dialog")).toBeNull();
});
