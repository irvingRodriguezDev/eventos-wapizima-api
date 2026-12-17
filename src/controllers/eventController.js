const { uploadToS3 } = require("../middlewares/uploadImage");
const {
  Event,
  EventImage,
  EventPaymentPlan,
  EventInstallmentRule,
  TicketType,
  Ticket,
  sequelize,
  Order,
} = require("../models");
const slugify = require("slugify");
const getS3Url = require("../helpers/getS3Url");
const { Op } = require("sequelize");
const { toCdmxDate, nowCdmxDate } = require("../utils/date");
/**
 * Crear Evento completo con Portada, Tipos de Boletos y Plan de Pagos
 */
const createEvent = async (req, res) => {
  const transaction = await sequelize.transaction();
  try {
    const {
      title,
      description,
      location,
      mapa,
      startDate,
      endDate,
      status,
      hasSeatingMap,
      percentageInitialPayment,
      daysBeforePayment,
      installmentSurchargePercentage,
    } = req.body;
    // 1. Crear Evento
    const slug = slugify(title, { lower: true, strict: true });
    const newEvent = await Event.create(
      {
        title,
        slug,
        description,
        location,
        mapa,
        startDate: toCdmxDate(startDate),
        endDate: endDate ? toCdmxDate(endDate) : null,
        allowsPaymentPlan: true,
        hasSeatingMap: hasSeatingMap || false,
        status,
        percentageInitialPayment,
        daysBeforePayment,
        installmentSurchargePercentage,
      },
      { transaction },
    );

    // 2. Crear Imagen de Portada (si existe URL de S3)
    if (req.file) {
      try {
        const s3Url = await uploadToS3(
          "eventoswapizima/events",
          req.file,
          newEvent.id,
        );

        await EventImage.create(
          { eventId: newEvent.id, s3Key: s3Url },
          { transaction },
        );
      } catch (s3Error) {
        console.error("Error subiendo a s3", s3Error);
        await transaction.rollback();
        return res.status(500).json({
          message: "Error al guardar la imagen en S3",
          error: s3Error.message,
        });
      }
    }

    await transaction.commit();
    return res.status(201).json({
      success: true,
      message: "Evento creado exitosamente",
      eventId: newEvent.id,
      slugEvent: newEvent.slug,
    });
  } catch (error) {
    await transaction.rollback();
    console.error("Error al crear evento:", error);
    return res
      .status(500)
      .json({ success: false, message: "Error al registrar el evento" });
  }
};
//funcion que nos permite obtener todos los eventos que se encuentran como borrador
const getAllEventsDrafted = async (req, res) => {
  try {
    const eventsdraft = await Event.findAll({
      where: { status: "draft", deletedAt: null },
      include: [
        {
          model: EventImage,
          as: "image",
          attributes: ["s3key"],
        },
        {
          model: TicketType,
          as: "ticketTypes",
          attributes: ["id", "name", "price", "totalQuantity"],
          order: [["price", "desc"]],
        },
        {
          model: EventPaymentPlan,
          as: "paymentPlan",
          attributes: ["id", "step", "concept", "percentage", "dueDate"],
        },
      ],
      order: [["startDate", "ASC"]],
    });
    const formattedEventsDraft = eventsdraft.map((event) => {
      const eventData = event.toJSON();
      return {
        ...eventData,
        image: eventData.image ? getS3Url(eventData.image.s3key) : null,
      };
    });
    return res.status(200).json(formattedEventsDraft);
  } catch (error) {
    console.log(
      error,
      "Hubo un error al obtener la lista de los eventos en borrador",
    );
    return res
      .status(500)
      .json({ message: "Hubo un error al listar los eventos" });
  }
};
//funcion que nos permite listar los eventos publicos
const getAllEventsPublished = async (req, res) => {
  try {
    const events = await Event.findAll({
      where: {
        status: "published",
        deletedAt: null,
        startDate: { [Op.gte]: nowCdmxDate() }, // Usa [Op.gt] si NO quieres incluir los de hoy
      },
      include: [
        {
          model: EventImage,
          as: "image",
          attributes: ["id", "s3key"],
        },
        {
          model: TicketType,
          as: "ticketTypes",
          attributes: [
            "id",
            "name",
            "price",
            "totalQuantity",
            "availableQuantity",
          ],
          where: { availableQuantity: { [Op.gt]: 0 } },
        },
      ],
      order: [
        ["startDate", "ASC"],
        [{ model: TicketType, as: "ticketTypes" }, "price", "DESC"],
      ],
    });

    const formatedEvents = events.map((event) => {
      const eventData = event.toJSON();

      return {
        ...eventData,
        // Si necesitas la imagen de S3
        image: eventData.image ? getS3Url(eventData.image.s3key) : null,

        // Formateamos startDate con dayjs (ej. "2026-12-18T00:00:00.000Z" -> formato limpio o ISO deseado)
        startDate: eventData.startDate
          ? toCdmxDate(eventData.startDate) // O el formato que prefieras
          : null,
      };
    });

    return res.status(200).json(formatedEvents);
  } catch (error) {
    console.log(
      error,
      "Hubo un error al obtener la lista de los eventos publicados",
    );
    return res
      .status(500)
      .json({ message: "Hubo un error al listar los eventos" });
  }
};

/*** Obtener detalle de un evento por ID o Slug*/
const getEventBySlug = async (req, res) => {
  try {
    const { slug } = req.params;

    const event = await Event.findOne({
      where: { slug, deletedAt: null },
      include: [
        { model: EventImage, as: "image", attributes: ["s3key"] },
        {
          model: TicketType,
          as: "ticketTypes",
          attributes: [
            "id",
            "name",
            "price",
            "totalQuantity",
            "color",
            "availableQuantity",
          ],
          where: { availableQuantity: { [Op.gt]: 0 } },
        },
      ],
      order: [[{ model: TicketType, as: "ticketTypes" }, "price", "DESC"]],
    });

    if (!event) {
      return res
        .status(404)
        .json({ success: false, message: "Evento no encontrado" });
    }

    const eventData = event.toJSON();

    // Consultar asientos ocupados solo si el evento usa mapa
    let occupiedSeats = [];
    if (eventData.hasSeatingMap) {
      const takenTickets = await Ticket.findAll({
        attributes: ["seatIdentifier"],
        where: {
          seatIdentifier: { [Op.ne]: null },
          status: ["reserved", "paid"],
        },
        include: [
          {
            model: Order,
            as: "order", // Ajusta este alias si tu asociación usa otro nombre
            where: { eventId: eventData.id },
            attributes: [],
          },
        ],
        raw: true,
      });

      occupiedSeats = takenTickets.map((t) => t.seatIdentifier);
    }

    const formattedEvent = {
      ...eventData,
      image: eventData.image ? getS3Url(eventData.image.s3key) : null,
      occupiedSeats,
    };

    return res.status(200).json(formattedEvent);
  } catch (error) {
    console.error("Error al obtener detalle del evento:", error);
    return res
      .status(500)
      .json({ success: false, message: "Error interno del servidor" });
  }
};

//Funcion para publicar un evento, asegurando que tenga un plan de pagos configurado antes de hacerlo disponible para la venta
const updateEventSettings = async (req, res) => {
  const transaction = await sequelize.transaction();

  try {
    const { id } = req.params;
    const { hasSeatingMap, seatingMapConfig, status = "published" } = req.body;

    const event = await Event.findByPk(id, { transaction });
    if (!event) {
      await transaction.rollback();
      return res.status(404).json({
        success: false,
        message: "El evento especificado no existe.",
      });
    }

    const fieldsToUpdate = {};
    const nextHasSeatingMap =
      hasSeatingMap !== undefined
        ? Boolean(hasSeatingMap)
        : event.hasSeatingMap;

    if (hasSeatingMap !== undefined) {
      fieldsToUpdate.hasSeatingMap = nextHasSeatingMap;
    }

    let rowBlocks = [];
    if (seatingMapConfig !== undefined) {
      fieldsToUpdate.seatingMapConfig = seatingMapConfig;

      if (seatingMapConfig && Array.isArray(seatingMapConfig.elements)) {
        rowBlocks = seatingMapConfig.elements.filter(
          (el) => el.type === "row_block",
        );
        const calculatedCapacity = rowBlocks.reduce(
          (sum, el) => sum + (parseInt(el.seatCount, 10) || 0),
          0,
        );
        fieldsToUpdate.totalCapacity = calculatedCapacity;
      }
    } else if (
      event.seatingMapConfig &&
      Array.isArray(event.seatingMapConfig.elements)
    ) {
      rowBlocks = event.seatingMapConfig.elements.filter(
        (el) => el.type === "row_block",
      );
    }

    if (status !== undefined) {
      if (status !== "published") {
        await transaction.rollback();
        return res.status(400).json({
          success: false,
          message:
            "Estado no válido. Solo se permite publicar como 'published'.",
        });
      }

      if (nextHasSeatingMap && rowBlocks.length === 0) {
        await transaction.rollback();
        return res.status(400).json({
          success: false,
          message:
            "Debes configurar al menos una fila de asientos antes de publicar el evento.",
        });
      }

      fieldsToUpdate.status = "published";
    }

    if (Object.keys(fieldsToUpdate).length > 0) {
      await event.update(fieldsToUpdate, { transaction });
    }

    await transaction.commit();

    const updatedEvent = await Event.findByPk(id, {
      include: [{ model: TicketType, as: "ticketTypes" }],
    });

    return res.status(200).json({
      success: true,
      message:
        fieldsToUpdate.status === "published"
          ? "Configuración guardada y evento publicado correctamente."
          : "Configuración del evento guardada correctamente.",
      data: updatedEvent,
    });
  } catch (error) {
    if (transaction && !transaction.finished) {
      await transaction.rollback();
    }

    console.error("Error al actualizar la configuración del evento:", error);
    return res.status(500).json({
      success: false,
      message: "Error interno al guardar la configuración del evento.",
      error: error.message,
    });
  }
};

module.exports = {
  getAllEventsDrafted,
  getAllEventsPublished,
  getEventBySlug,
  createEvent,
  updateEventSettings,
};
