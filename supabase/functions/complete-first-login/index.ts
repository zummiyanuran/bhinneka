import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const respond = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { ...corsHeaders, "Content-Type": "application/json" },
});
Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return respond({ error: "Method not allowed" }, 405);
  try {
    const token = (req.headers.get("Authorization") || "").replace(/^Bearer\\s+/i, "");
    if (!token) return respond({ error: "Sesi login tidak ditemukan." }, 401);
    const url = Deno.env.get("SUPABASE_URL");
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY") || Deno.env.get("SUPABASE_PUBLISHABLE_KEY");
    if (!url || !serviceKey || !anonKey) throw new Error("Konfigurasi Supabase belum lengkap.");
    const userClient = createClient(url, anonKey, { auth: { persistSession: false } });
    const adminClient = createClient(url, serviceKey, { auth: { persistSession: false } });
    const { data: authData, error: authError } = await userClient.auth.getUser(token);
    if (authError || !authData.user) return respond({ error: "Sesi login tidak valid." }, 401);
    const user = authData.user;
    if (user.app_metadata?.must_change_password !== true) {
      return respond({ error: "Akun ini tidak memerlukan penggantian password awal." }, 409);
    }
    const body = await req.json();
    const newPassword = String(body?.new_password || "");
    if (newPassword.length < 8) return respond({ error: "Password baru minimal 8 karakter." }, 400);
    const nextMetadata = { ...(user.app_metadata || {}) };
    delete nextMetadata.must_change_password;
    const { error: updateError } = await adminClient.auth.admin.updateUserById(user.id, {
      password: newPassword,
      app_metadata: nextMetadata,
    });
    if (updateError) throw updateError;
    return respond({ success: true, message: "Password berhasil diperbarui." });
  } catch (error) {
    return respond({ error: error instanceof Error ? error.message : String(error) }, 500);
  }
});
