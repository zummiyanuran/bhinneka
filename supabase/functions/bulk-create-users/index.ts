import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { ...corsHeaders, "Content-Type": "application/json" },
});
const clean = (value: unknown) => String(value ?? "").trim();
const optionalNumber = (value: unknown): number | null => {
  if (value === "" || value === null || value === undefined) return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new Error("Saldo cuti harus berupa angka bulat minimal 0.");
  return n;
};
const validDate = (value: unknown): string | null => {
  const s = clean(value);
  if (!s) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(s + "T00:00:00Z"))) {
    throw new Error("Format tanggal harus YYYY-MM-DD.");
  }
  return s;
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  try {
    const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    if (!token) return json({ error: "Sesi tidak valid." }, 401);
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY") || Deno.env.get("SUPABASE_PUBLISHABLE_KEY")!;
    if (!supabaseUrl || !serviceKey || !anonKey) throw new Error("Supabase environment secrets are incomplete.");
    const admin = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false } });
    const callerClient = createClient(supabaseUrl, anonKey, { auth: { persistSession: false } });
    const { data: callerData, error: callerError } = await callerClient.auth.getUser(token);
    if (callerError || !callerData.user) return json({ error: "Autentikasi gagal." }, 401);
    const { data: callerProfile, error: profileError } = await admin.from("profiles")
      .select("role").eq("id", callerData.user.id).single();
    if (profileError || callerProfile?.role !== "superadmin") return json({ error: "Akses khusus Super Admin." }, 403);

    const body = await req.json();
    const users = Array.isArray(body.users) ? body.users : [];
    if (!users.length || users.length > 300) return json({ error: "Jumlah data harus 1 sampai 300 pengguna." }, 400);

    const { data: profiles, error: listError } = await admin.from("profiles")
      .select("id,nama_lengkap,full_name,email,employee_id,supervisor_id");
    if (listError) throw listError;
    const byEmail = new Map<string, any>();
    const nameToId = new Map<string, string>();
    const employeeIds = new Map<string, string>();
    for (const p of profiles || []) {
      if (p.email) byEmail.set(clean(p.email).toLowerCase(), p);
      const n = clean(p.nama_lengkap || p.full_name).toLowerCase();
      if (n) nameToId.set(n, p.id);
      const eid = clean(p.employee_id).toLowerCase();
      if (eid) employeeIds.set(eid, p.id);
    }

    const created: Array<{ id: string; name: string; email: string }> = [];
    const updated: Array<{ id: string; name: string; email: string; approval: string }> = [];
    const failed: Array<{ email: string; error: string }> = [];
    const approvalWarnings: string[] = [];
    const seenEmails = new Set<string>();
    const seenEmployeeIds = new Set<string>();

    for (const row of users) {
      const name = clean(row.full_name);
      const email = clean(row.email).toLowerCase();
      const position = clean(row.job_position);
      const unit = clean(row.unit_kerja);
      const employeeId = clean(row.employee_id);
      try {
        if (!name || !email || !position || !unit) throw new Error("Nama, email, organisasi, dan posisi wajib diisi.");
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error("Format email tidak valid.");
        if (seenEmails.has(email)) throw new Error("Email duplikat dalam file.");
        seenEmails.add(email);
        const eidKey = employeeId.toLowerCase();
        if (eidKey && seenEmployeeIds.has(eidKey)) throw new Error("Employee ID duplikat dalam file.");
        if (eidKey) seenEmployeeIds.add(eidKey);
        const existing = byEmail.get(email);
        if (eidKey) {
          const owner = employeeIds.get(eidKey);
          if (owner && owner !== existing?.id) throw new Error("Employee ID sudah digunakan akun lain: " + employeeId);
        }
        const joinDate = validDate(row.tanggal_bergabung);
        const endDate = validDate(row.tanggal_berakhir);
        if (joinDate && endDate && endDate < joinDate) throw new Error("Tanggal berakhir tidak boleh lebih awal dari tanggal bergabung.");
        const annual = optionalNumber(row.saldo_cuti_tahunan);
        const compensation = optionalNumber(row.saldo_cuti_kompensasi);
        const bigLeave = optionalNumber(row.saldo_cuti_besar);
        const jobLevel = clean(row.job_level) || null;
        const approval = clean(row.approval_line);

        let userId: string;
        if (existing) {
          userId = existing.id;
          const patch: Record<string, unknown> = {
            nama_lengkap: name, full_name: name, email, unit_kerja: unit,
            job_position: position,
          };
          if (employeeId) patch.employee_id = employeeId;
          if (jobLevel) patch.job_level = jobLevel;
          if (joinDate) patch.tanggal_bergabung = joinDate;
          if (endDate) patch.tanggal_berakhir = endDate;
          if (annual !== null) patch.saldo_cuti_tahunan = annual;
          if (compensation !== null) patch.saldo_cuti_kompensasi = compensation;
          if (bigLeave !== null) patch.saldo_cuti_besar = bigLeave;
          const { error } = await admin.from("profiles").update(patch).eq("id", userId);
          if (error) throw error;
          updated.push({ id: userId, name, email, approval });
          byEmail.set(email, { ...existing, ...patch });
        } else {
          const { data: authResult, error: createError } = await admin.auth.admin.createUser({
            email, password: ["#merajut", "2027"].join(""), email_confirm: true,
            app_metadata: { must_change_password: true },
            user_metadata: { full_name: name, nama_lengkap: name, role: "user", unit_kerja: unit,
              job_position: position, job_level: jobLevel, employee_id: employeeId || null,
              tanggal_bergabung: joinDate },
          });
          if (createError || !authResult.user) throw new Error(createError?.message || "Gagal membuat akun.");
          userId = authResult.user.id;
          const patch: Record<string, unknown> = {
            nama_lengkap: name, full_name: name, email, role: "user", unit_kerja: unit,
            job_position: position, job_level: jobLevel, employee_id: employeeId || null,
            tanggal_bergabung: joinDate, tanggal_berakhir: endDate,
          };
          if (annual !== null) patch.saldo_cuti_tahunan = annual;
          if (compensation !== null) patch.saldo_cuti_kompensasi = compensation;
          if (bigLeave !== null) patch.saldo_cuti_besar = bigLeave;
          let saved = false;
          for (let attempt = 0; attempt < 8; attempt++) {
            const { error } = await admin.from("profiles").update(patch).eq("id", userId);
            if (!error) { saved = true; break; }
            await new Promise((resolve) => setTimeout(resolve, 400));
          }
          if (!saved) throw new Error("Akun Auth dibuat, tetapi profil belum berhasil diperbarui. Periksa trigger profiles.");
          created.push({ id: userId, name, email });
          byEmail.set(email, { id: userId, ...patch });
        }
        nameToId.set(name.toLowerCase(), userId);
        if (employeeId) employeeIds.set(employeeId.toLowerCase(), userId);
      } catch (error) {
        failed.push({ email, error: error instanceof Error ? error.message : String(error) });
      }
    }

    let approvalUpdated = 0;
    for (const item of [...updated, ...created.map(x => ({ ...x, approval: clean(users.find((u: any) => clean(u.email).toLowerCase() === x.email)?.approval_line) }))]) {
      if (!item.approval) continue; // Blank Approval Line preserves the existing relationship.
      const supervisorId = nameToId.get(item.approval.toLowerCase());
      if (!supervisorId) {
        approvalWarnings.push(item.name + ": atasan '" + item.approval + "' tidak ditemukan; relasi lama tidak diubah.");
        continue;
      }
      if (supervisorId === item.id) {
        approvalWarnings.push(item.name + ": Approval Line tidak boleh menunjuk dirinya sendiri.");
        continue;
      }
      const { error } = await admin.from("profiles").update({ supervisor_id: supervisorId }).eq("id", item.id);
      if (error) approvalWarnings.push(item.name + ": gagal menyimpan Approval Line (" + error.message + ").");
      else approvalUpdated++;
    }
    return json({ created: created.length, updated: updated.length, failed,
      approval_updated: approvalUpdated, approval_warnings: approvalWarnings });
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : String(error) }, 500);
  }
});
