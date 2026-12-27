import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { createContext, type ReactNode, useContext } from "react";
import { Pressable, Text, View } from "react-native";
import { errorText } from "./setup-view";

export type Theme = PluginSurfaceProps["theme"];

export const SETUP_SCREEN_ID = "setup";
export const REVIEW_SCREEN_ID = "review";

/** A screen says here whether it is compact, so that its buttons are tall enough to touch. */
export const CompactContext = createContext(false);

export function dateLabel(value: string): string {
  return new Date(value).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

interface ButtonProps {
  label: string;
  /** Says which thing the button acts on, where the label alone does not. */
  accessibilityLabel?: string;
  onPress(): void;
  disabled?: boolean;
  primary?: boolean;
  theme: Theme;
}

export function Button({ label, accessibilityLabel, onPress, disabled = false, primary = false, theme }: ButtonProps) {
  const compact = useContext(CompactContext);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={{
        minHeight: compact ? 44 : 36,
        justifyContent: "center",
        alignItems: "center",
        paddingHorizontal: compact ? 16 : 12,
        borderRadius: 8,
        backgroundColor: primary ? theme.colors.accent : theme.colors.surface2,
        opacity: disabled ? 0.5 : 1,
      }}
    >
      <Text style={{ color: primary ? theme.colors.accentForeground : theme.colors.foreground }}>{label}</Text>
    </Pressable>
  );
}

export function Buttons({ children }: { children: ReactNode }) {
  return <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>{children}</View>;
}

export function Note({ theme, children }: { theme: Theme; children: ReactNode }) {
  return <Text style={{ color: theme.colors.foregroundMuted }}>{children}</Text>;
}

/** Nothing while there is no error. */
export function Failure({ theme, error }: { theme: Theme; error: unknown }) {
  if (!error) return null;
  return (
    <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger }}>
      {errorText(error)}
    </Text>
  );
}
