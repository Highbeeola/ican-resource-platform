"use server";

import { createClient } from "@/lib/supabase/server";
import { createClient as createSupabaseAdmin } from "@supabase/supabase-js";
import { revalidatePath } from "next/cache";

// Admin client bypasses RLS safely ONLY on the server after strict verification
function getAdminSupabase() {
  return createSupabaseAdmin(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
  );
}

export async function verifyAndEnroll(reference: string, levelId: string) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) return { error: "You must be logged in." };

  const adminSupabase = getAdminSupabase();

  try {
    // 1. Check if this payment reference was already used
    const { data: existingRef } = await adminSupabase
      .from("enrollments")
      .select("id, user_id, level_id")
      .eq("payment_reference", reference)
      .maybeSingle();

    if (existingRef) {
      // If webhook already enrolled this exact user/level, treat as success!
      if (existingRef.user_id === user.id && existingRef.level_id === levelId) {
        return { success: true };
      }
      return { error: "This payment reference has already been used." };
    }

    // 2. Fetch the REAL expected price from the database (never trust the browser!)
    const { data: level, error: levelError } = await adminSupabase
      .from("levels")
      .select("price")
      .eq("id", levelId)
      .single();

    if (levelError || !level) return { error: "Invalid course level." };

    const expectedPrice = Number(level.price || 0);
    if (expectedPrice <= 0)
      return { error: "This level does not require payment." };

    // 3. Verify transaction directly with Paystack
    const paystackRes = await fetch(
      `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
      {
        headers: { Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}` },
        cache: "no-store",
      },
    );
    const paystackData = await paystackRes.json();

    if (!paystackData.status || paystackData.data.status !== "success") {
      return { error: "Payment was not successful." };
    }

    // 4. Strictly verify Currency and Amount Paid (Paystack returns Kobo)
    const amountPaidNaira = paystackData.data.amount / 100;
    if (
      paystackData.data.currency !== "NGN" ||
      amountPaidNaira < expectedPrice
    ) {
      return {
        error: `Amount mismatch. Paid ₦${amountPaidNaira}, expected ₦${expectedPrice}.`,
      };
    }

    // 5. Grant Enrollment using Admin client
    const { error: dbError } = await adminSupabase.from("enrollments").upsert(
      {
        user_id: user.id,
        level_id: levelId,
        amount_paid: amountPaidNaira,
        payment_reference: reference,
        status: "active",
      },
      { onConflict: "user_id,level_id" },
    );

    if (dbError) return { error: dbError.message };

    revalidatePath("/");
    revalidatePath("/dashboard");
    revalidatePath("/resources");
    return { success: true };
  } catch (err) {
    console.error("Payment verification error:", err);
    return { error: "Server error during verification." };
  }
}
