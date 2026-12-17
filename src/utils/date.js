const dayjs = require("dayjs");
const utc = require("dayjs/plugin/utc");
const timezone = require("dayjs/plugin/timezone");

dayjs.extend(utc);
dayjs.extend(timezone);

const TZ = "America/Mexico_City";

const toCdmxDate = (value) => {
  if (!value) return null;
  // Si el string ya trae zona horaria (Z o +-HH:mm), lo convertimos a CDMX;
  // si viene sin zona (ej. "2027-01-06T18:30" o "2027-01-06 18:30:00"), lo interpretamos como CDMX.
  const hasTz = /([zZ]|[+-]\d{2}:?\d{2})$/.test(String(value).trim());
  return (hasTz ? dayjs(value).tz(TZ) : dayjs.tz(value, TZ)).toDate();
};

const nowCdmxDate = () => dayjs().tz(TZ).toDate();

module.exports = { dayjs, TZ, toCdmxDate, nowCdmxDate };
