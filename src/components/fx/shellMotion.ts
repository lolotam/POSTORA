import { createContext, useContext } from "react";

// Public routes keep their marketing animations. Only the dashboard opts into instant paint.
const ShellInstantMotionContext = createContext(false);
export const ShellInstantMotionProvider = ShellInstantMotionContext.Provider;

export function useShellInstantMotion(): boolean {
  return useContext(ShellInstantMotionContext);
}
