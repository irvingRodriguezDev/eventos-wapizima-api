const {
  Order,
  Ticket,
  TicketType,
  Event,
  Coupon,
  Payment,
  sequelize,
} = require("../models");
const stripe = require("stripe")(process.env.STRIPE_SECRET_KEY); // Asegúrate de tener tu instancia de Stripe

exports.createOrder = async (req, res) => {
  const transaction = await sequelize.transaction();

  try {
    const {
      eventId,
      ticketTypeId,
      quantity = 1,
      paymentType = "FULL", // 'FULL' o 'PLAN'
      couponId = null, // Opcional
      customerDetails, // { email, name, picture, email_verified, username }
      selectedSeats = [], // Opcional para eventos con mapa
      userId,
    } = req.body;

    // 1. Validar existencia del Evento
    const event = await Event.findByPk(eventId, { transaction });
    if (!event) {
      await transaction.rollback();
      return res.status(404).json({
        success: false,
        message: "El evento seleccionado no existe.",
      });
    }

    if (paymentType === "PLAN" && !event.allowsPaymentPlan) {
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message: "Este evento no cuenta con modalidad de plan de pagos.",
      });
    }

    // 2. Validar Tipo de Boleto y Stock (Precio real desde BD)
    const ticketType = await TicketType.findByPk(ticketTypeId, { transaction });
    if (!ticketType) {
      await transaction.rollback();
      return res.status(404).json({
        success: false,
        message: "El tipo de boleto seleccionado no existe.",
      });
    }

    const useSeatingMap =
      Boolean(event.hasSeatingMap) &&
      Array.isArray(selectedSeats) &&
      selectedSeats.length > 0;

    const requestedQuantity = useSeatingMap
      ? selectedSeats.length
      : parseInt(quantity, 10);

    if (!requestedQuantity || requestedQuantity < 1) {
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message: "La cantidad de boletos debe ser mayor a cero.",
      });
    }

    if (ticketType.availableQuantity < requestedQuantity) {
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message: `Stock insuficiente. Solo quedan ${ticketType.availableQuantity} boletos disponibles.`,
      });
    }

    // 3. Normalizar y validar disponibilidad de asientos si el evento usa mapa
    let normalizedSeats = [];
    if (useSeatingMap) {
      normalizedSeats = selectedSeats.map((seat) => {
        if (typeof seat === "string") {
          const parts = seat.split("-");
          const parsedSeatNum = parseInt(parts[parts.length - 1], 10);
          return {
            seatIdentifier: seat,
            seatNumber: Number.isNaN(parsedSeatNum) ? seat : parsedSeatNum,
          };
        }

        const rowLabel = seat.rowLabel ?? "";
        const seatNumber = seat.seatNumber;
        const seatIdentifier =
          seat.seatIdentifier ||
          seat.seatKey ||
          (rowLabel && seatNumber !== undefined
            ? `${rowLabel}-${seatNumber}`
            : String(seatNumber));

        return {
          seatIdentifier,
          seatNumber,
        };
      });

      const identifiers = normalizedSeats.map((s) => s.seatIdentifier);
      const uniqueIdentifiers = new Set(identifiers);

      if (uniqueIdentifiers.size !== identifiers.length) {
        await transaction.rollback();
        return res.status(400).json({
          success: false,
          message: "Se enviaron asientos duplicados en la misma selección.",
        });
      }

      const alreadyTaken = await Ticket.findAll({
        where: {
          seatIdentifier: Array.from(uniqueIdentifiers),
          status: ["reserved", "paid"],
        },
        include: [
          {
            model: Order,
            as: "order", // Ajusta este alias si tu asociación usa otro nombre
            where: { eventId },
            attributes: [],
          },
        ],
        transaction,
      });

      if (alreadyTaken.length > 0) {
        const takenSeats = alreadyTaken.map((t) => t.seatIdentifier).join(", ");
        await transaction.rollback();
        return res.status(409).json({
          success: false,
          message: `Los siguientes asientos ya no están disponibles: ${takenSeats}`,
        });
      }
    }

    // 4. CÁLCULO SEGURO EN EL BACKEND
    const unitPrice = Number(ticketType.price);
    const rawSubtotal = Number((unitPrice * requestedQuantity).toFixed(2));

    let discountAmount = 0;
    let appliedCouponId = null;

    // 5. Validar Cupón si fue enviado (Solo aplica si paymentType === 'FULL')
    if (couponId && paymentType === "FULL") {
      const coupon = await Coupon.findOne({
        where: { id: couponId, isActive: true },
        transaction,
      });

      if (coupon) {
        const now = new Date();
        const isValidDates =
          (!coupon.validFrom || now >= new Date(coupon.validFrom)) &&
          (!coupon.validUntil || now <= new Date(coupon.validUntil));

        const hasUses = !coupon.maxUses || coupon.currentUses < coupon.maxUses;
        const matchesEvent =
          !coupon.eventId || Number(coupon.eventId) === Number(eventId);
        const meetsMinPurchase =
          rawSubtotal >= Number(coupon.minPurchaseAmount || 0);

        if (isValidDates && hasUses && matchesEvent && meetsMinPurchase) {
          appliedCouponId = coupon.id;
          const couponValue = Number(coupon.discountValue);

          if (coupon.discountType === "FIXED") {
            discountAmount = Math.min(rawSubtotal, couponValue);
          } else if (coupon.discountType === "PERCENTAGE") {
            discountAmount = (rawSubtotal * couponValue) / 100;
          }

          discountAmount = Number(discountAmount.toFixed(2));

          // Incrementar uso del cupón de manera atómica
          await coupon.increment("currentUses", { by: 1, transaction });
        }
      }
    }

    // 6. Cálculos Oficiales de Totales, Ajuste de Plan y Saldos
    let surchargeAmount = 0;
    let subtotalForOrder = rawSubtotal;
    let totalAmountCalculated = 0;
    let totalPaidCalculated = 0;
    let balancePendingCalculated = 0;

    if (paymentType === "FULL") {
      totalAmountCalculated = Number(
        Math.max(0, rawSubtotal - discountAmount).toFixed(2),
      );
      totalPaidCalculated = totalAmountCalculated;
      balancePendingCalculated = 0;
    } else if (paymentType === "PLAN") {
      const rawSurchargePct = Number(event.installmentSurchargePercentage) || 0;
      const clampedSurchargePct = Math.min(10, Math.max(0, rawSurchargePct));

      surchargeAmount = Number(
        (rawSubtotal * (clampedSurchargePct / 100)).toFixed(2),
      );
      subtotalForOrder = Number((rawSubtotal + surchargeAmount).toFixed(2));
      totalAmountCalculated = subtotalForOrder;

      const depositPercentage =
        event.percentageInitialPayment !== null &&
        event.percentageInitialPayment !== undefined
          ? Number(event.percentageInitialPayment)
          : 40;

      totalPaidCalculated = Number(
        ((totalAmountCalculated * depositPercentage) / 100).toFixed(2),
      );
      balancePendingCalculated = Number(
        Math.max(0, totalAmountCalculated - totalPaidCalculated).toFixed(2),
      );
    }

    const generateOrderNumber = () => {
      const prefix = "WAP";
      const randomPart = Math.random()
        .toString(36)
        .substring(2, 8)
        .toUpperCase();
      const datePart = new Date().toISOString().slice(2, 10).replace(/-/g, "");
      return `${prefix}-${datePart}-${randomPart}`;
    };

    let orderNumber;
    let isUnique = false;

    while (!isUnique) {
      orderNumber = generateOrderNumber();
      const existingOrder = await Order.findOne({
        where: { orderNumber },
        transaction,
      });
      if (!existingOrder) {
        isUnique = true;
      }
    }

    // 7. Crear Registro de Orden con los datos calculados por el servidor
    const newOrder = await Order.create(
      {
        eventId,
        ticketTypeId,
        couponId: appliedCouponId,
        quantity: requestedQuantity,
        orderNumber,
        unitPrice,
        subtotal: subtotalForOrder,
        discountAmount,
        totalAmount: totalAmountCalculated,
        totalPaid: totalPaidCalculated,
        balancePending: balancePendingCalculated,
        paymentType,
        status: "pending_payment",
        customerName: customerDetails?.name,
        customerEmail: customerDetails?.email,
        customerUsername: customerDetails?.username,
        userId,
      },
      { transaction },
    );

    const generateTicketCode = () => {
      const randomStr = Math.random()
        .toString(36)
        .substring(2, 8)
        .toUpperCase();
      const timestamp = Date.now().toString(36).toUpperCase();
      return `TKT-${timestamp}-${randomStr}`;
    };

    // 8. Generar Registros de Tickets Individuales / Asientos
    const ticketsToCreate = [];
    if (useSeatingMap) {
      normalizedSeats.forEach((seat) => {
        ticketsToCreate.push({
          orderId: newOrder.id,
          ticketTypeId,
          ticketCode: generateTicketCode(),
          seatNumber: seat.seatNumber,
          seatIdentifier: seat.seatIdentifier,
          status: "reserved",
        });
      });
    } else {
      for (let i = 0; i < requestedQuantity; i++) {
        ticketsToCreate.push({
          orderId: newOrder.id,
          ticketTypeId,
          ticketCode: generateTicketCode(),
          status: "reserved",
        });
      }
    }

    await Ticket.bulkCreate(ticketsToCreate, { transaction });

    // 9. Actualizar Stock de Boletos
    await ticketType.decrement("availableQuantity", {
      by: requestedQuantity,
      transaction,
    });

    // 10. Integración con Stripe Checkout (Usando el monto oficial calculado)
    const amountToChargeInCents = Math.round(newOrder.totalPaid * 100);
    const idempotencyKey = `order_${newOrder.id}_${Date.now()}`;

    const session = await stripe.checkout.sessions.create(
      {
        mode: "payment",
        customer_email: customerDetails?.email,
        line_items: [
          {
            price_data: {
              currency: "mxn",
              product_data: {
                name: `Boleto ${ticketType.name} - ${event.title}`,
                description:
                  paymentType === "PLAN"
                    ? "Enganche / Apartado de Lugar"
                    : "Pago de Contado",
              },
              unit_amount: amountToChargeInCents,
            },
            quantity: 1,
          },
        ],
        metadata: {
          orderId: newOrder.id,
          eventId,
          paymentType,
          userId,
        },
        success_url: `${process.env.FRONTEND_URL}/payment-success?session_id={CHECKOUT_SESSION_ID}&type=${paymentType}`,
        cancel_url: `${process.env.FRONTEND_URL}/payment-cancel`,
      },
      {
        idempotencyKey,
      },
    );

    newOrder.stripeSessionId = session.id;
    await newOrder.save({ transaction });

    await transaction.commit();

    return res.status(201).json({
      success: true,
      message: "Orden y reserva registradas correctamente.",
      checkoutUrl: session.url,
      orderId: newOrder.id,
    });
  } catch (error) {
    try {
      await transaction.rollback();
    } catch (rollbackError) {
      console.error("Error al revertir transacción:", rollbackError);
    }
    console.error("Error al crear la orden de compra:", error);
    return res.status(500).json({
      success: false,
      message: "Ocurrió un error al procesar la reserva de boletos.",
    });
  }
};
exports.createInstallmentCheckout = async (req, res) => {
  const transaction = await sequelize.transaction();

  try {
    const { orderId, amount } = req.body;

    // 1. Validar existencia de la orden
    const order = await Order.findOne({
      where: {
        id: orderId,
      },
      include: [
        { model: Event, as: "event" },
        { model: TicketType, as: "ticketType" },
      ],
      transaction,
    });

    if (!order) {
      await transaction.rollback();
      return res.status(404).json({
        success: false,
        message: "La orden no existe o no pertenece a tu usuario.",
      });
    }

    // 2. Validaciones de negocio y montos
    const balancePending = Number(order.balancePending);
    const amountToPay = Number(amount);
    const remainingAfterPayment = balancePending - amountToPay;
    if (remainingAfterPayment > 0 && remainingAfterPayment < 10) {
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message: `No puedes dejar un saldo pendiente menor a $10.00 MXN. Debes abonar exactamente $${balancePending.toFixed(2)} para liquidar tu orden.`,
      });
    }
    if (order.status === "completed" || balancePending <= 0) {
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message: "Esta orden ya se encuentra totalmente liquidada.",
      });
    }

    if (amountToPay < 10) {
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message: "El monto mínimo para abonar es de $10.00 MXN.",
      });
    }

    if (amountToPay > balancePending) {
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message: `El monto no puede exceder el saldo pendiente ($${balancePending.toFixed(2)} MXN).`,
      });
    }

    // Convertir a centavos para Stripe
    const amountInCents = Math.round(amountToPay * 100);

    // 3. Generar Idempotency Key única para este intento de abono
    const idempotencyKey = `installment_order_${order.id}_${Date.now()}`;

    // 4. Crear la sesión de Stripe Checkout
    const session = await stripe.checkout.sessions.create(
      {
        mode: "payment",
        customer_email: order.customerEmail,
        line_items: [
          {
            price_data: {
              currency: "mxn",
              product_data: {
                name: `Abono a Orden #${order.orderNumber}`,
                description: `Abono parcial para ${order.event?.title} (${order.ticketType?.name})`,
              },
              unit_amount: amountInCents,
            },
            quantity: 1,
          },
        ],
        metadata: {
          orderId: order.id,
          eventId: order.eventId,
          paymentType: "INSTALLMENT_PAYMENT", // Identificador para el webhook
          amountPaid: amountToPay.toString(),
        },
        success_url: `${process.env.FRONTEND_URL}/payment-success?session_id={CHECKOUT_SESSION_ID}&type=INSTALLMENT`,
        cancel_url: `${process.env.FRONTEND_URL}/payment-cancel`,
      },
      {
        idempotencyKey: idempotencyKey, // 👈 Clave de idempotencia
      },
    );

    await transaction.commit();

    return res.status(200).json({
      success: true,
      checkoutUrl: session.url,
      sessionId: session.id,
    });
  } catch (error) {
    await transaction.rollback();
    console.error("Error al crear la sesión de abono en Stripe:", error);
    return res.status(500).json({
      success: false,
      message: "Ocurrió un error al procesar la solicitud de pago.",
    });
  }
};
