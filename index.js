// index.js
// package.json: { "type": "module" }
// npm i express mysql2

import express from "express";
import mysql from "mysql2/promise";
import { userPersonalDetails } from "./controllers/userPersonalDetails.js";

const app = express();
app.use(express.json());

// ------------------- MySQL Pool -------------------
const mysqlConnection = mysql.createPool({
  host: "localhost",
  user: "root",
  password: "",
  database: "Fastfiber",
  waitForConnections: true,
  connectionLimit: 10,
});

export const checkDBConnection = async () => {
  try {
    const connection = await mysqlConnection.getConnection();
    console.log("Database connected successfully");
    connection.release();
  } catch (error) {
    console.error("Database connection failed:", error.message);
  }
};

// LIST ALL EMPLOYEES (NO AUTH)
// GET /api/employees?perpage=50&page=1&search=john
app.get("/api/employees", async function listAllEmployees(req, res) {
  try {
    const perPage = Math.min(Number(req.query.perpage || 50), 200);
    const page = Math.max(Number(req.query.page || 1), 1);
    const search = String(req.query.search || "").trim();
    const offset = (page - 1) * perPage;

    const where = [];
    const params = [];

    if (search) {
      where.push(`(
        u.first_name LIKE ?
        OR u.last_name LIKE ?
        OR CONCAT(u.first_name,' ',u.last_name) LIKE ?
        OR u.email LIKE ?
        OR u.employee_id LIKE ?
      )`);
      params.push(`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`);
    }

    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

    // total count
    const [countRows] = await mysqlConnection.query(
      `SELECT COUNT(*) AS total FROM users u ${whereSql}`,
      params
    );
    const total = Number(countRows?.[0]?.total || 0);

    // main list (adds office_name, state_code, manager info, wages_status)
    const [users] = await mysqlConnection.query(
      `
      SELECT
        u.*,
        s.state_code AS state_code,
        l.office_name AS office_name,
        mgr.is_manager AS is_manager,
        mgr.effective_date AS is_manager_effective_date,
        COALESCE(pw.wages_status, 0) AS wages_status
      FROM users u
      LEFT JOIN states s ON s.id = u.state_id
      LEFT JOIN locations l ON l.id = u.office_id

      -- latest manager history row as of today
      LEFT JOIN (
        SELECT h.user_id, h.is_manager, h.effective_date
        FROM user_is_manager_histories h
        INNER JOIN (
          SELECT user_id, effective_date, MAX(id) AS max_id
          FROM user_is_manager_histories
          WHERE effective_date <= CURDATE()
          GROUP BY user_id, effective_date
        ) x ON x.user_id = h.user_id AND x.effective_date = h.effective_date AND x.max_id = h.id
        INNER JOIN (
          SELECT user_id, MAX(effective_date) AS max_effective_date
          FROM user_is_manager_histories
          WHERE effective_date <= CURDATE()
          GROUP BY user_id
        ) y ON y.user_id = h.user_id AND y.max_effective_date = h.effective_date
      ) mgr ON mgr.user_id = u.id

      -- latest org history sub_position_id as of today
      LEFT JOIN (
        SELECT h.user_id, h.sub_position_id
        FROM user_organization_history h
        INNER JOIN (
          SELECT user_id, effective_date, MAX(id) AS max_id
          FROM user_organization_history
          WHERE effective_date <= CURDATE()
          GROUP BY user_id, effective_date
        ) x ON x.user_id = h.user_id AND x.effective_date = h.effective_date AND x.max_id = h.id
        INNER JOIN (
          SELECT user_id, MAX(effective_date) AS max_effective_date
          FROM user_organization_history
          WHERE effective_date <= CURDATE()
          GROUP BY user_id
        ) y ON y.user_id = h.user_id AND y.max_effective_date = h.effective_date
      ) uoh ON uoh.user_id = u.id

      LEFT JOIN position_wages pw
        ON pw.position_id = COALESCE(uoh.sub_position_id, u.sub_position_id)

      ${whereSql}
      ORDER BY u.id DESC
      LIMIT ? OFFSET ?
      `,
      [...params, perPage, offset]
    );

    // additional locations for returned users (grouped by office_id like Laravel)
    const userIds = users.map((u) => u.id);
    let additionalByUser = new Map();

    if (userIds.length) {
      const placeholders = userIds.map(() => "?").join(",");
      const [alRows] = await mysqlConnection.query(
        `
        SELECT
          al.user_id,
          al.id,
          al.office_id,
          al.state_id,
          s.name AS state_name,
          s.state_code AS state_code,
          al.city_id,
          c.name AS city_name,
          l.office_name AS office_name
        FROM additional_locations al
        INNER JOIN (
          SELECT user_id, office_id, MAX(id) AS max_id
          FROM additional_locations
          WHERE user_id IN (${placeholders})
          GROUP BY user_id, office_id
        ) x ON x.max_id = al.id
        LEFT JOIN states s ON s.id = al.state_id
        LEFT JOIN cities c ON c.id = al.city_id
        LEFT JOIN locations l ON l.id = al.office_id
        ORDER BY al.id DESC
        `,
        userIds
      );

      for (const row of alRows) {
        const item = {
          id: row.id ?? null,
          state_id: row.state_id ?? null,
          state_name: row.state_name ?? null,
          state_code: row.state_code ?? null,
          city_id: row.city_id ?? null,
          city_name: row.city_name ?? null,
          office_id: row.office_id ?? null,
          office_name: row.office_name ?? null,
        };

        if (!additionalByUser.has(row.user_id)) additionalByUser.set(row.user_id, []);
        additionalByUser.get(row.user_id).push(item);
      }
    }

    // build final data array
    const domain = process.env.APP_DOMAIN_NAME || "";
    const data = users.map((u) => {
      const user = { ...u };

      // remove sensitive fields
      delete user.password;
      delete user.remember_token;

      user.employee_image_s3 = user.image ? `${domain}/${user.image}` : null;
      user.additional_location = additionalByUser.get(user.id) ?? [];

      user.access_rights = [];
      user.profile_access_config = [];

      return user;
    });

    return res.json({
      ApiName: "employees-list",
      status: true,
      message: "Successfully.",
      data: {
        current_page: page,
        per_page: perPage,
        total,
        data,
      },
    });
  } catch (e) {
    return res.status(500).json({
      ApiName: "employees-list",
      status: false,
      message: e.message,
    });
  }
});




// GET /api/employees/:id/personal-details
app.get("/api/employees/:id",async function(req,res) {
  try {
    const { id } = req.params;
    const effectiveDate = new Date().toISOString().split("T")[0];

    // 1. Main user + state, city, office, team, group, recruiter
    const [users] = await mysqlConnection.query(
      `SELECT u.*,
              s.name        AS state_name,
              s.state_code  AS state_code,
              c.name        AS city_name,
              l.office_name AS office_name,
              g.name        AS group_name,
              CONCAT(rec.first_name,' ',rec.last_name) AS recruiter_name
       FROM users u
       LEFT JOIN states    s   ON s.id   = u.state_id
       LEFT JOIN cities    c   ON c.id   = u.city_id
       LEFT JOIN locations l   ON l.id   = u.office_id
       LEFT JOIN teams     t   ON t.id   = u.team_id
       LEFT JOIN \`group_masters\` g   ON g.id   = u.group_id
       LEFT JOIN users     rec ON rec.id = u.recruiter_id
       WHERE u.id = ?`,
      [id]
    );

    if (!users.length) {
      return res.status(400).json({
        status: false,
        key: "userOrganizationDetails",
        message: "User not found!!",
      });
    }

    const user   = users[0];
    const userId = user.id;

    // 2. CRM data
    const [crms] = await mysqlConnection.query(
      `SELECT * FROM crms WHERE id = 3 AND status = 1 LIMIT 1`
    );
    const crmData = crms[0] ?? null;

    const evereeWorklioStatus = await getEvereeWorklioEnableStatus();

    // Helper: latest record <= effectiveDate, fallback to earliest >= effectiveDate
    const effectiveRow = async (sqlLTE, sqlGTE, params) => {
      const [r1] = await mysqlConnection.query(sqlLTE, [...params, effectiveDate]);
      if (r1.length) return r1[0];
      const [r2] = await mysqlConnection.query(sqlGTE, [...params, effectiveDate]);
      return r2[0] ?? null;
    };

    // 3. is_manager history
    const isManagerRow = await effectiveRow(
      `SELECT * FROM user_is_manager_histories WHERE user_id = ? AND effective_date <= ? ORDER BY effective_date DESC, id DESC LIMIT 1`,
      `SELECT * FROM user_is_manager_histories WHERE user_id = ? AND effective_date >= ? ORDER BY effective_date ASC,  id DESC LIMIT 1`,
      [userId]
    );

    // 4. Manager history
    const managerRow = await effectiveRow(
      `SELECT umh.*, CONCAT(u.first_name,' ',u.last_name) AS manager_full_name
       FROM user_manager_histories umh
       LEFT JOIN users u ON u.id = umh.manager_id
       WHERE umh.user_id = ? AND umh.effective_date <= ?
       ORDER BY umh.effective_date DESC, umh.id DESC LIMIT 1`,
      `SELECT umh.*, CONCAT(u.first_name,' ',u.last_name) AS manager_full_name
       FROM user_manager_histories umh
       LEFT JOIN users u ON u.id = umh.manager_id
       WHERE umh.user_id = ? AND umh.effective_date >= ?
       ORDER BY umh.effective_date ASC, umh.id DESC LIMIT 1`,
      [userId]
    );

    // 5. User organization history (position + sub-position)
    const orgRow = await effectiveRow(
      `SELECT uoh.*,
              p.position_name  AS position_name, p.id AS pos_id,
              sp.position_name AS sub_position_name, sp.id AS sub_pos_id, sp.is_selfgen
       FROM user_organization_history uoh
       LEFT JOIN positions p  ON p.id  = uoh.position_id
       LEFT JOIN positions sp ON sp.id = uoh.sub_position_id
       WHERE uoh.user_id = ? AND uoh.effective_date <= ?
       ORDER BY uoh.effective_date DESC, uoh.id DESC LIMIT 1`,
      `SELECT uoh.*,
              p.position_name  AS position_name, p.id AS pos_id,
              sp.position_name AS sub_position_name, sp.id AS sub_pos_id, sp.is_selfgen
       FROM user_organization_history uoh
       LEFT JOIN positions p  ON p.id  = uoh.position_id
       LEFT JOIN positions sp ON sp.id = uoh.sub_position_id
       WHERE uoh.user_id = ? AND uoh.effective_date >= ?
       ORDER BY uoh.effective_date ASC, uoh.id DESC LIMIT 1`,
      [userId]
    );

    // 6. Additional locations (grouped by effective date — mirrors PHP exactly)
    let additionalOffice = [];
    let [alAnchor] = await mysqlConnection.query(
      `SELECT effective_date FROM additional_locations
       WHERE user_id = ? AND effective_date <= ?
       ORDER BY effective_date DESC, id DESC LIMIT 1`,
      [userId, effectiveDate]
    );
    let alEffDate = alAnchor[0]?.effective_date ?? null;

    if (!alEffDate) {
      [alAnchor] = await mysqlConnection.query(
        `SELECT effective_date FROM additional_locations
         WHERE user_id = ? AND effective_date >= ?
         ORDER BY effective_date ASC, id DESC LIMIT 1`,
        [userId, effectiveDate]
      );
      alEffDate = alAnchor[0]?.effective_date ?? null;
    }

    if (alEffDate) {
      const [alRows] = await mysqlConnection.query(
        `SELECT al.state_id, s.name AS state_name, al.office_id, l.office_name
         FROM additional_locations al
         LEFT JOIN states    s ON s.id = al.state_id
         LEFT JOIN locations l ON l.id = al.office_id
         WHERE al.user_id = ? AND al.effective_date = ?`,
        [userId, alEffDate]
      );
      additionalOffice = alRows.map((loc) => ({
        state_id:    loc.state_id    ?? null,
        state_name:  loc.state_name  ?? null,
        office_id:   loc.office_id   ?? null,
        office_name: loc.office_name ?? null,
      }));
    }

    // 7. Total employees under this manager
    const [cntRows] = await mysqlConnection.query(
      `SELECT COUNT(*) AS total FROM users WHERE manager_id = ?`, [userId]
    );
    const totalEmployee = Number(cntRows[0]?.total ?? 0);

    // 8. Everee onboarding process flag
    let evereeOnboardingProcess = 0;
    if (crmData && user.worker_type === "1099" && user.everee_workerId) {
      evereeOnboardingProcess = 1;
    } else if (
      crmData && ["w2", "W2"].includes(user.worker_type) &&
      user.everee_workerId && user.everee_embed_onboard_profile == 1
    ) {
      evereeOnboardingProcess = 1;
    }

    // 9. Transfer history
    const [transferRows] = await mysqlConnection.query(
      `SELECT * FROM w2_user_transfer_histories WHERE user_id = ? LIMIT 1`, [userId]
    );
    const userTransferData = transferRows[0] ?? null;
    let transfer_worker_location      = user.worker_type;
    let transfer_worker_location_date = null;
    if (userTransferData) {
      transfer_worker_location = userTransferData.type;
      transfer_worker_location_date =
        transfer_worker_location === "1099"
          ? userTransferData.contractor_transfer_date
          : userTransferData.employee_transfer_date;
    }

    // 10. Business address
    const [addrRows] = await mysqlConnection.query(
      `SELECT * FROM users_business_address WHERE user_id = ? LIMIT 1`, [userId]
    );
    const address_data = addrRows[0] ?? null;

    // 11. Onboarding employees
    const [onboardRows] = await mysqlConnection.query(
      `SELECT * FROM onboarding_employees WHERE user_id = ? LIMIT 1`, [userId]
    );
    const OnboardingEmployee = onboardRows[0] ?? null;

    const [draftRows] = await mysqlConnection.query(
      `SELECT * FROM onboarding_employees
       WHERE user_id = ? AND status_id IN (8) AND is_new_contract = 1
       ORDER BY created_at DESC LIMIT 1`,
      [userId]
    );
    const DraftOnboardingEmployee = draftRows[0] ?? null;

    // 12. Worklio timesheet button
    let worklio_timesheet_btn = 0;
    if (user.worklio_employee_id && user.status_id == 1) {
      const [tsRows] = await mysqlConnection.query(
        `SELECT COUNT(*) AS cnt FROM worklio_timesheet_settings WHERE employee_id = ?`,
        [user.worklio_employee_id]
      );
      worklio_timesheet_btn = Number(tsRows[0]?.cnt ?? 0) > 0 ? 0 : 1;
    }

    // 13. Additional recruiter details (max 2 rows)
    const [additionalDetails] = await mysqlConnection.query(
      `SELECT uad.recruiter_id,
              CONCAT(u.first_name,' ',u.last_name) AS recruiter_full_name
       FROM additional_recruters uad
       LEFT JOIN users u ON u.id = uad.recruiter_id
       WHERE uad.user_id = ?
       ORDER BY uad.id ASC LIMIT 2`,
      [userId]
    );
    const detail0 = additionalDetails[0] ?? null;
    const detail1 = additionalDetails[1] ?? null;

    // 14. Flexible IDs
    const [flexRows] = await mysqlConnection.query(
      `SELECT id, user_id, flexible_id_type, flexible_id_value
       FROM user_flexible_ids WHERE user_id = ?`,
      [userId]
    );

    // Build response (1-to-1 match with PHP $response array)
    const response = {
      id:                                          userId,
      onboarding_employee_id:                      OnboardingEmployee?.id ?? null,
      draft_onboarding_employee_id:                DraftOnboardingEmployee?.id ?? null,
      employee_id:                                 user.employee_id,
      first_name:                                  user.first_name,
      middle_name:                                 user.middle_name,
      last_name:                                   user.last_name,
      position:                                    orgRow?.position_name ?? null,
      position_id:                                 orgRow?.pos_id ?? null,
      sub_position_id:                             orgRow?.sub_pos_id ?? null,
      sub_position_name:                           orgRow?.sub_position_name ?? null,
      main_role:                                   orgRow?.is_selfgen ?? null,
      group_id:                                    user.group_id,
      group_name:                                  user.group_name ?? null,
      manager_id:                                  managerRow?.manager_id ?? null,
      manager_name:                                managerRow?.manager_full_name ?? null,
      is_manager:                                  isManagerRow?.is_manager ?? 0,
      is_super_admin:                              user.is_super_admin,
      office_id:                                   user.office_id,
      total_employee:                              totalEmployee,
      mobile_no:                                   user.mobile_no,
      recruiter_id:                                user.recruiter_id,
      recruiter_name:                              user.recruiter_name ?? null,
      sex:                                         user.sex,
      dob:                                         user.dob,
      image:                                       user.image,
      email:                                       user.email,
      home_address:                                user.home_address,
      home_address_line_1:                         user.home_address_line_1,
      home_address_line_2:                         user.home_address_line_2,
      home_address_state:                          user.home_address_state,
      home_address_city:                           user.home_address_city,
      home_address_zip:                            user.home_address_zip,
      home_address_lat:                            user.home_address_lat,
      home_address_long:                           user.home_address_long,
      home_address_timezone:                       user.home_address_timezone,
      //business_address:                            address_data?.business_address ?? null,
      business_address_line_1:                     address_data?.business_address_line_1 ?? null,
      business_address_line_2:                     address_data?.business_address_line_2 ?? null,
      business_address_state:                      address_data?.business_address_state ?? null,
      business_address_city:                       address_data?.business_address_city ?? null,
      business_address_zip:                        address_data?.business_address_zip ?? null,
      business_address_lat:                        address_data?.business_address_lat ?? null,
      business_address_long:                       address_data?.business_address_long ?? null,
      business_address_timezone:                   address_data?.business_address_timezone ?? null,
      work_email:                                  user.work_email,
      city_id:                                     user.city_id,
      city:                                        user.city_name ?? null,
      state_id:                                    user.state_id,
      state_name:                                  user.state_name ?? null,
      state_code:                                  user.state_code ?? null,
      zip_code:                                    user.zip_code,
      stop_payroll:                                user.stop_payroll,
      disable_login:                               user.disable_login,
      status_id:                                   user.status_id,
      emergency_contact_name:                      user.emergency_contact_name,
      emergency_phone:                             user.emergency_phone,
      emergency_contact_relationship:              user.emergency_contact_relationship,
      emergency_contact_relationship_id:           user.emergency_contact_relationship_id,
      emergency_contact_first_name:                user.emergency_contact_first_name,
      emergency_contact_last_name:                 user.emergency_contact_last_name,
      emergrncy_contact_address:                   user.emergrncy_contact_address,
      emergency_address_line_1:                    user.emergency_address_line_1,
      emergency_address_line_2:                    user.emergency_address_line_2,
      emergency_address_lat:                       user.emergency_address_lat,
      emergency_address_long:                      user.emergency_address_long,
      emergency_address_timezone:                  user.emergency_address_timezone,
      emergrncy_contact_city:                      user.emergrncy_contact_city,
      emergrncy_contact_state:                     user.emergrncy_contact_state,
      emergrncy_contact_zip_code:                  user.emergrncy_contact_zip_code,
      additional_info_for_employee_to_get_started: user.additional_info_for_employee_to_get_started,
      employee_personal_detail:                    user.employee_personal_detail,
      tax_information:                             user.tax_information,
      social_sequrity_no:                          user.social_sequrity_no,
      name_of_bank:                                user.name_of_bank,
      routing_no:                                  user.routing_no,
      account_no:                                  user.account_no,
      confirm_account_no:                          user.confirm_account_no,
      account_name:                                user.account_name,
      type_of_account:                             user.type_of_account,
      additional_recruiter1_id:                    detail0?.recruiter_id ?? null,
      additional_recruiter1_name:                  detail0?.recruiter_full_name ?? null,
      additional_recruiter1_type:                  detail0?.system_type ?? null,
      additional_recruiter2_id:                    detail1?.recruiter_id ?? null,
      additional_recruiter2_name:                  detail1?.recruiter_full_name ?? null,
      additional_recruiter2_type:                  detail1?.system_type ?? null,
      team_id:                                     user.team_id,
      team_name:                                   user.team_name ?? null,
      entity_type:                                 user.entity_type,
      business_type:                               user.business_type,
      business_name:                               user.business_name,
      business_ein:                                user.business_ein,
      user_profile_s3:                             user.image
                                                     ? s3_getTempUrl(`${process.env.DOMAIN_NAME}/${user.image}`)
                                                     : null,
      first_time_changed_password:                 user.first_time_changed_password,
      additional_locations:                        additionalOffice,
      everee_workerId:                             user.everee_workerId,
      everee_onboarding_process:                   evereeOnboardingProcess,
      worker_type:                                 user.worker_type ?? "1099",
      dismiss:                                     0,
      terminate:                                   0,
      contract_ended:                              user.contract_ended ?? 0,
      last_effective_date:                         null,
      period_of_agreement_end_date:                user.end_date ?? null,
      period_of_agreement_start_date:              user.period_of_agreement_start_date ?? null,
      transfer_worker_location,
      transfer_worker_location_date,
      everee_error_msg:                            null,
      employee_admin_only_fields:                  user.employee_admin_only_fields ?? null,
      arena_theme:                                 "default",
      theme_config:                                null,
      worklio_timesheet_btn,
      worklio_employee_id:                         user.worklio_employee_id ?? null,
      is_wfh:                                      user.is_wfh ?? 0,
      everee_worklio_onboarding_process:           0,
      flexible_ids:                                flexRows,
    };

    // everee_worklio_onboarding_process final flags (same logic as PHP)
    if (
      crmData && response.worker_type === "1099" &&
      response.everee_workerId && evereeWorklioStatus.everee_1099 == 1
    ) {
      response.everee_worklio_onboarding_process = 1;
    } else if (
      crmData && ["w2", "W2"].includes(response.worker_type) &&
      response.everee_workerId && user.everee_embed_onboard_profile == 1
    ) {
      response.everee_worklio_onboarding_process = 1;
    }

    if (
      response.worklio_employee_id &&
      (evereeWorklioStatus.worklio_w2 == 1 || evereeWorklioStatus.worklio_1099 == 1)
    ) {
      response.everee_worklio_onboarding_process = 1;
    }

    return res.status(200).json({
      status: true,
      APIName: "userPersonalDetails",
      message: "Successfully.",
      data: response,
    });
  } catch (e) {
    return res.status(500).json({
      status: false,
      key: "userPersonalDetails",
      message: e.message,
    });
  }
});

//app.get("/api/employees/:id", userPersonalDetails);



// GET /api/employees/:id
// export async function userPersonalDetails(req, res) {
  
// }

  

// ------------------- START SERVER -------------------
checkDBConnection();
app.listen(3000, () => console.log("Server running on port 3000"));