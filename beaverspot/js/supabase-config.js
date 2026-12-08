/* ==========================================================
   Supabase connection for accounts, reviews and room photos.
   Paste your project's values here (Supabase dashboard > Project Settings > API):
     url:     the "Project URL", e.g. "https://abcdefghijkl.supabase.co"
     anonKey: the "anon" / "public" key (a long string starting with "eyJ")
   The anon key is meant to be public: it only allows what the Row Level
   Security rules in supabase/schema.sql allow, so it is fine to commit.
   NEVER put the "service_role" key here.

   googleAuth: set to true after turning on Google under
   Authentication > Providers, to show a "Continue with Google" button.

   Left empty, the site works as before (map, directions, reviews saved in
   the browser) and the account pages say accounts are not set up yet.
   ========================================================== */
window.BEAVERSPOT_SUPABASE = {
  url: "https://karajgmsalhrezresexy.supabase.co",
  anonKey: "sb_publishable_D8xSxJIpP2JZoN7bUn73fg_vpy6HQG6",
  googleAuth: false,
};
