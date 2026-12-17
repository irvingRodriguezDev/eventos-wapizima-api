const { Sequelize } = require("sequelize");

const sequelize = new Sequelize(
  process.env.DB_NAME,
  process.env.DB_USER,
  process.env.DB_PASSWORD,
  {
    host: process.env.DB_HOST,
    port: 3306,
    dialect: "mysql",
    logging: false,
    timezone: "-06:00",
    dialectOptions: {
      dateStrings: false,
    },
    pool: {
      max: 15,
      min: 2,
      acquire: 60000,
      idle: 100000,
    },
  },
);

module.exports = sequelize;
