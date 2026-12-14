/**
 * flags.js — temporary deployment switches.
 *
 * SIGNUPS_OPEN = false pauses new registrations for the whole app:
 *   - the sign-up screen becomes a "registration paused" notice,
 *   - the onboarding steps (username + subject choice) cannot be started,
 *   - every "create an account" call to action is replaced with "log in".
 *
 * Existing accounts keep working normally — they can log in, open their
 * dashboard and keep all of their data. Flip this to true and redeploy to
 * re-open registration.
 *
 * For a hard block that also stops people calling the Supabase auth API
 * directly, turn off "Allow new users to sign up" in the Supabase dashboard
 * (Authentication → Sign In / Providers). Existing accounts can still log in.
 */
export const SIGNUPS_OPEN = false;
