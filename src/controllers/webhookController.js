const {
  Order,
  Ticket,
  Payment,
  Event,
  TicketType,
  sequelize,
} = require("../models");
const stripe = require("stripe")(process.env.STRIPE_SECRET_KEY);
const {
  sendTicketsEmail,
  sendDepositConfirmationEmail,
} = require("../services/emailService");
const { Op } = require("sequelize");
const roundMoney = (value) => Number((Number(value) || 0).toFixed(2));

const handleStripeWebhook = async (req, res) => {
  let shouldSendTicketsEmail = false;
  let shouldSendDepositEmail = false;
  const sig = req.headers["stripe-signature"];
  const endpointSecret = process.env.STRIPE_WEBHOOK_SECRET_PAYMENTS;

  let event;

  try {
    event = stripe.webhooks.constructEvent(req.body, sig, endpointSecret);
  } catch (err) {
    console.error(`⚠️ Error de firma en Webhook: ${err.message}`);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  if (event.type === "checkout.session.completed") {
    const session = event.data.object;
    const { orderId, paymentType } = session.metadata || {};

    if (!orderId) {
      console.error("❌ Webhook recibido sin orderId en los metadatos.");
      return res
        .status(400)
        .json({ received: false, message: "Missing orderId" });
    }

    const transaction = await sequelize.transaction();

    try {
      // 1. Validar si este payment_intent ya fue registrado en Payments
      const existingPayment = await Payment.findOne({
        where: {
          stripePaymentIntentId: session.payment_intent,
        },
        transaction,
      });

      if (existingPayment) {
        console.log(
          "⚠️ El pago ya había sido registrado anteriormente. Ignorando webhook duplicado.",
        );
        await transaction.rollback();
        return res.status(200).json({
          received: true,
          message: "Pago ya registrado anteriormente",
        });
      }

      // 2. Buscar la orden incluyendo modelos necesarios
      const order = await Order.findByPk(orderId, {
        include: [
          { model: Event, as: "event" },
          { model: TicketType, as: "ticketType" },
          { model: Ticket, as: "tickets" },
        ],
        transaction,
      });

      if (!order) {
        await transaction.rollback();
        return res
          .status(404)
          .json({ received: false, message: "Order not found" });
      }

      // Evitar doble procesamiento si la orden ya está completa
      if (order.status === "completed") {
        await transaction.rollback();
        return res
          .status(200)
          .json({ received: true, message: "Order already processed" });
      }

      const amountFromStripe = roundMoney(
        (Number(session.amount_total) || 0) / 100,
      );
      const orderTotal = roundMoney(order.totalAmount);

      // -------------------------------------------------------------
      // CASO A: PAGO DE CONTADO (FULL)
      // -------------------------------------------------------------
      if (paymentType === "FULL") {
        order.status = "completed";
        order.stripePaymentIntentId = session.payment_intent;
        order.totalPaid = orderTotal;
        order.balancePending = 0;
        await order.save({ transaction });

        await Ticket.update(
          { status: "reserved" },
          { where: { orderId: order.id }, transaction },
        );

        await Payment.create(
          {
            orderId: order.id,
            amount: amountFromStripe || orderTotal,
            paymentMethod: "stripe",
            stripeSessionId: session.id,
            stripePaymentIntentId: session.payment_intent,
            status: "succeeded",
          },
          { transaction },
        );

        shouldSendTicketsEmail = true;
      }
      // -------------------------------------------------------------
      // CASO B: PRIMER PAGO / ENGANCHE DE PLAN DE PAGOS (PLAN)
      // -------------------------------------------------------------
      else if (paymentType === "PLAN") {
        await Payment.create(
          {
            orderId: order.id,
            amount: amountFromStripe,
            paymentMethod: "stripe",
            stripeSessionId: session.id,
            stripePaymentIntentId: session.payment_intent,
            status: "succeeded",
          },
          { transaction },
        );

        const existingPaid = roundMoney(order.totalPaid);
        const newTotalPaid = roundMoney(
          existingPaid > 0 ? existingPaid : amountFromStripe,
        );
        const newBalancePending = roundMoney(
          Math.max(0, orderTotal - newTotalPaid),
        );
        const isFullyPaid = newBalancePending <= 0;

        order.totalPaid = newTotalPaid;
        order.balancePending = newBalancePending;
        order.stripePaymentIntentId = session.payment_intent;
        order.status = isFullyPaid ? "completed" : "active_plan";
        await order.save({ transaction });

        await Ticket.update(
          { status: "reserved" },
          { where: { orderId: order.id }, transaction },
        );
        shouldSendDepositEmail = true;
        if (isFullyPaid) {
          shouldSendTicketsEmail = true;
        }
      }
      // -------------------------------------------------------------
      // CASO C: ABONO SUBSECUENTE A ORDEN EXISTENTE (INSTALLMENT_PAYMENT)
      // -------------------------------------------------------------
      else if (paymentType === "INSTALLMENT_PAYMENT") {
        await Payment.create(
          {
            orderId: order.id,
            amount: amountFromStripe,
            paymentMethod: "stripe",
            stripeSessionId: session.id,
            stripePaymentIntentId: session.payment_intent,
            status: "succeeded",
          },
          { transaction },
        );

        const newTotalPaid = roundMoney(
          roundMoney(order.totalPaid) + amountFromStripe,
        );
        const newBalancePending = roundMoney(
          Math.max(0, orderTotal - newTotalPaid),
        );
        const isFullyPaid = newBalancePending <= 0;

        order.totalPaid = newTotalPaid;
        order.balancePending = newBalancePending;
        order.status = isFullyPaid ? "completed" : "active_plan";
        await order.save({ transaction });

        if (isFullyPaid) {
          shouldSendEmail = true;
        }
      }

      // Confirmar transacción en BD
      await transaction.commit();

      // 4. DISPARAR ENVÍO DE CORREO (Fuera de la transacción y tras el commit)
      if (shouldSendTicketsEmail) {
        const tickets = await Ticket.findAll({ where: { orderId: order.id } });
        sendTicketsEmail(order, tickets)
          .then(() =>
            console.log(
              `📧 Correo de boletos enviado a ${order.customerEmail}`,
            ),
          )
          .catch((err) =>
            console.error(`❌ Error al enviar correo via Resend:`, err),
          );
      } else if (shouldSendDepositEmail) {
        sendDepositConfirmationEmail(order)
          .then(() =>
            console.log(
              `📧 Correo de apartado enviado a ${order.customerEmail}`,
            ),
          )
          .catch((err) =>
            console.error(
              `❌ Error al enviar correo de apartado via Resend:`,
              err,
            ),
          );
      }

      return res.status(200).json({ received: true });
    } catch (dbError) {
      try {
        await transaction.rollback();
      } catch (rollbackError) {
        console.error("⚠️ Error al hacer rollback en webhook:", rollbackError);
      }
      console.error(
        "❌ Error al procesar la orden en la BD desde el Webhook:",
        dbError,
      );
      return res.status(500).json({ received: false, error: dbError.message });
    }
  }

  res.status(200).json({ received: true });
};

module.exports = { handleStripeWebhook };
