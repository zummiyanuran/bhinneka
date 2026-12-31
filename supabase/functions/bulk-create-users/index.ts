import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

function roleFromPosition(position: string): string {
  const p = position.toLowerCase();
  if (p.includes("sekretaris jenderal") || (p.includes("koordinator") && !p.includes("asisten"))) return "koordinator";
  if (p.includes("asisten koordinator") || p.includes("sekretaris pimpinan")) return "asisten_koordinator";
  if (p.includes("tenaga pendukung teknis")) return "teknis";
  if (p.includes("tenaga pendukung administrasi")) return "administrasi";
  if (p.includes("magang") || p.includes("pemagang")) return "magang";
  if (p.includes("staf") || p.includes("sekretaris") || p.includes("petugas") || p.includes("resepsionis") || p.includes("kurir") || p.includes("pengemudi")) return "staf_divisi";
  return "administrasi";
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  try {
    const authHeader = req.headers.get("Authorization") || "";
    const token = authHeader.replace(/^Bearer\s+/i, "");
    if (!token) return json({ error: "Sesi tidak valid." }, 401);

    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY") || Deno.env.get("SUPABASE_PUBLISHABLE_KEY")!;
    if (!supabaseUrl || !serviceKey || !anonKey) throw new Error("Supabase environment secrets are incomplete.");

    const admin = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false } });
    const callerClient = createClient(supabaseUrl, anonKey, { auth: { persistSession: false } });
    const { data: callerData, error: callerError } = await callerClient.auth.getUser(token);
    if (callerError || !callerData.user) return json({ error: "Autentikasi gagal." }, 401);

    const { data: callerProfile, error: profileError } = await admin
      .from("profiles").select("role").eq("id", callerData.user.id).single();
    if (profileError || callerProfile?.role !== "superadmin") return json({ error: "Akses khusus Super Admin." }, 403);

    const body = await req.json();
    const users = Array.isArray(body.users) ? body.users : [];
    if (!users.length || users.length > 300) return json({ error: "Jumlah data harus 1 sampai 300 pengguna." }, 400);

    const { data: existingProfiles, error: existingError } = await admin
      .from("profiles").select("id,nama_lengkap,full_name,email,employee_id");
    if (existingError) throw existingError;

    const nameToId = new Map<string, string>();
    const emailSet = new Set<string>();
    for (const p of existingProfiles || []) {
      if (p.nama_lengkap || p.full_name) nameToId.set(String(p.nama_lengkap || p.full_name).trim().toLowerCase(), p.id);
      if (p.email) emailSet.add(String(p.email).toLowerCase());
    }

    const created: Array<{ id: string; name: string; email: string; approval: string }> = [];
    const failed: Array<{ email: string; error: string }> = [];
    const approvalWarnings: string[] = [];

    for (const row of users) {
      const name = String(row.full_name || "").trim();
      const email = String(row.email || "").trim().toLowerCase();
      const position = String(row.job_position || "").trim();
      const unit = String(row.unit_kerja || "").trim();
      if (!name || !email || !position || !unit) {
        failed.push({ email, error: "Nama, email, organisasi, dan job position wajib diisi." });
        continue;
      }
      if (emailSet.has(email)) {
        failed.push({ email, error: "Email sudah terdaftar." });
        continue;
      }

      const role = roleFromPosition(position);
      const metadata = {
        full_name: name,
        nama_lengkap: name,
        role,
        unit_kerja: unit,
        job_position: position,
        job_level: String(row.job_level || "").trim() || null,
        employee_id: String(row.employee_id || "").trim() || null,
        tanggal_bergabung: String(row.tanggal_bergabung || "").trim() || null,
      };
      const { data: authResult, error: createError } = await admin.auth.admin.createUser({
        email,
        password: "123456",
        email_confirm: true,
        user_metadata: metadata,
      });
      if (createError || !authResult.user) {
        failed.push({ email, error: createError?.message || "Gagal membuat akun." });
        continue;
      }
      emailSet.add(email);
      const supervisorName = String(row.approval_line || "").trim();
      created.push({ id: authResult.user.id, name, email, approval: supervisorName });
      nameToId.set(name.toLowerCase(), authResult.user.id);

      // Trigger profile may be asynchronous; retry a few times before reporting failure.
      let profileReady = false;
      for (let attempt = 0; attempt < 5; attempt++) {
        const { error } = await admin.from("profiles").update({
          nama_lengkap: name,
          full_name: name,
          email,
          role,
          unit_kerja: unit,
          job_position: position,
          job_level: metadata.job_level,
          employee_id: metadata.employee_id,
          tanggal_bergabung: metadata.tanggal_bergabung,
        }).eq("id", authResult.user.id);
        if (!error) { profileReady = true; break; }
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      if (!profileReady) failed.push({ email, error: "Akun Auth dibuat, tetapi profil belum berhasil diperbarui. Periksa trigger/tabel profiles." });
    }

    let approvalUpdated = 0;
    for (const item of created) {
      if (!item.approval) continue;
      const supervisorId = nameToId.get(item.approval.toLowerCase());
      if (!supervisorId) {
        approvalWarnings.push(item.name + ": atasan '" + item.approval + "' tidak ditemukan.");
        continue;
      }
      if (supervisorId === item.id) {
        approvalWarnings.push(item.name + ": Approval Line tidak boleh menunjuk dirinya sendiri.");
        continue;
      }
      const { error } = await admin.from("profiles")
        .update({ supervisor_id: supervisorId })
        .eq("id", item.id);
      if (error) approvalWarnings.push(item.name + ": gagal menyimpan Approval Line (" + error.message + ").");
      else approvalUpdated++;
    }

    return json({
      created: created.length,
      failed,
      approval_updated: approvalUpdated,
      approval_warnings: approvalWarnings,
    });
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : String(error) }, 500);
  }
});
