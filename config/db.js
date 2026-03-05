import mysql from "mysql2/promise";

const mysqlConnection = mysql.createPool({
  host: "localhost",
  user: "root",
  password: "",
  database: "Fastfiber",
  waitForConnections: true,
  connectionLimit: 10
});



export const checkDBConnection = async () => {
    try {
      const connection = await mysqlConnection.getConnection();
      console.log("Database connected successfully");
      connection.release(); // very important
    } catch (error) {
      console.error("Database connection failed:", error.message);
    }
  };

export default mysqlConnection;