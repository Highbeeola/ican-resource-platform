import crypto from "crypto";
import { NextResponse } from "next/server";
import { createClient as createSupabaseAdmin } from "@supabase/supabase-js";

export async function POST(req: Request) {
  try {
    const rawBody = await req.text();
    const signature = req.headers.get("x-paystack-signature");

    // 1. Verify this webhook genuinely came from Paystack
    const hash = crypto
      .createHmac("sha512", process.env.PAYSTACK_SECRET_KEY!)
      .update(rawBody)
      .digest("hex");

    if (!signature || hash !== signature) {
      return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
    }

    const event = JSON.parse(rawBody);

    // 2. Only process successful charges
    if (event.event === "charge.success") {
      const { reference, amount, currency, metadata } = event.data;
      const userId = metadata?.user_id;
      const levelId = metadata?.level_id;

      if (!userId || !levelId || currency !== "NGN") {
        return NextResponse.json({ received: true });
      }

      const adminSupabase = createSupabaseAdmin(
        process.env.NEXT_PUBLIC_SUPABASE_URL!,
        process.env.SUPABASE_SERVICE_ROLE_KEY!,
      );

      // Check expected price from DB
      const { data: level } = await adminSupabase
        .from("levels")
        .select("price")
        .eq("id", levelId)
        .single();

      const expectedPrice = Number(level?.price || 0);
      const amountPaidNaira = amount / 100;

      if (level && amountPaidNaira >= expectedPrice) {
        await adminSupabase.from("enrollments").upsert(
          {
            user_id: userId,
            level_id: levelId,
            amount_paid: amountPaidNaira,
            payment_reference: reference,
            status: "active",
          },
          { onConflict: "user_id,level_id" },
        );
      }
    }

    return NextResponse.json({ received: true }, { status: 200 });
  } catch (err) {
    console.error("Webhook error:", err);
    return NextResponse.json(
      { error: "Webhook handler failed" },
      { status: 500 },
    );
  }
}
