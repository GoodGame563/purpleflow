/** Observed desktop host and exact current-user login item state. No owner capability is exposed. */
export type BackgroundLoginStatus = {
  supported: boolean;
  enabled: boolean;
  executable: string;
  args: string[];
  error: string | null;
};

export type BackgroundDesktopStatus = {
  enabled: boolean;
  trayAvailable: boolean;
  error: string | null;
  login: BackgroundLoginStatus;
};
