/**
 * Files for the "Retail sources and demand (sample)" model: a CRM export and the ERP schema both hold customers, a web
 * shop JSON feed holds orders, and three demand files (two SQL reports and a Tableau workbook) say what people use.
 * The two revenue reports calculate revenue differently on purpose.
 */

export const SAMPLE_SOURCES: { fileName: string; content: string }[] = [
  {
    fileName: "crm_customers.csv",
    content: `customer_id,email,full_name,phone,segment,loyalty_tier,created_on
C-1001,ada@example.com,Ada Lovelace,+44 20 7946 0001,Retail,Gold,2023-01-14
C-1002,grace@example.com,Grace Hopper,+1 617 555 0102,Business,Silver,2023-02-02
C-1003,alan@example.com,Alan Turing,+44 161 555 0103,Retail,,2023-03-21
C-1004,edsger@example.com,Edsger Dijkstra,+31 20 555 0104,Business,Gold,2023-04-09
C-1005,barbara@example.com,Barbara Liskov,+1 617 555 0105,Retail,Bronze,2023-05-30
C-1006,donald@example.com,Donald Knuth,+1 650 555 0106,Retail,Silver,2023-06-11
`,
  },
  {
    fileName: "erp_schema.sql",
    content: `-- ERP order management schema (PostgreSQL)
CREATE TABLE erp.customers (
  cust_no INTEGER NOT NULL PRIMARY KEY,
  email VARCHAR(255) NOT NULL,
  legal_name VARCHAR(200) NOT NULL,
  billing_city VARCHAR(100),
  country_code CHAR(2) NOT NULL,
  credit_limit DECIMAL(12,2)
);
COMMENT ON TABLE erp.customers IS 'Customers that buy on account';

CREATE TABLE erp.product_categories (
  category_id INTEGER NOT NULL PRIMARY KEY,
  category_name VARCHAR(100) NOT NULL
);

CREATE TABLE erp.products (
  sku VARCHAR(20) NOT NULL PRIMARY KEY,
  product_name VARCHAR(200) NOT NULL,
  category_id INTEGER NOT NULL REFERENCES erp.product_categories(category_id),
  list_price DECIMAL(10,2) NOT NULL,
  discontinued BOOLEAN NOT NULL DEFAULT false
);

CREATE TABLE erp.sales_orders (
  order_no INTEGER NOT NULL PRIMARY KEY,
  cust_no INTEGER NOT NULL REFERENCES erp.customers(cust_no),
  order_date DATE NOT NULL,
  status VARCHAR(20) NOT NULL,
  channel VARCHAR(20) NOT NULL
);

CREATE TABLE erp.order_lines (
  order_no INTEGER NOT NULL REFERENCES erp.sales_orders(order_no),
  line_no INTEGER NOT NULL,
  sku VARCHAR(20) NOT NULL REFERENCES erp.products(sku),
  quantity INTEGER NOT NULL,
  unit_price DECIMAL(10,2) NOT NULL,
  discount_pct DECIMAL(5,4) NOT NULL DEFAULT 0,
  PRIMARY KEY (order_no, line_no)
);
COMMENT ON TABLE erp.order_lines IS 'One product on an order';
`,
  },
  {
    fileName: "web_orders.json",
    content: JSON.stringify(
      [
        { web_order_id: "W-5001", customer_email: "ada@example.com", ordered_at: "2024-05-01T10:15:00Z", device: "mobile", items: [{ sku: "BK-001", qty: 2, price: 19.99 }, { sku: "BK-007", qty: 1, price: 45.0 }] },
        { web_order_id: "W-5002", customer_email: "grace@example.com", ordered_at: "2024-05-02T08:00:00Z", device: "desktop", items: [{ sku: "BK-003", qty: 5, price: 9.5 }] },
        { web_order_id: "W-5003", customer_email: "donald@example.com", ordered_at: "2024-05-03T19:42:10Z", device: "mobile", items: [{ sku: "BK-001", qty: 1, price: 19.99 }, { sku: "BK-010", qty: 3, price: 12.0 }] },
        { web_order_id: "W-5004", customer_email: "barbara@example.com", ordered_at: "2024-05-04T07:05:00Z", device: "tablet", items: [{ sku: "BK-007", qty: 1, price: 45.0 }] },
      ],
      null,
      2,
    ),
  },
];

export const SAMPLE_DEMAND: { fileName: string; content: string }[] = [
  {
    fileName: "monthly_net_revenue.sql",
    content: `-- Finance: net revenue by month and customer segment (after discounts)
SELECT
  DATE_TRUNC('month', o.order_date) AS month,
  c.segment,
  SUM(l.quantity * l.unit_price * (1 - l.discount_pct)) AS net_revenue,
  COUNT(DISTINCT o.order_no) AS orders
FROM erp.sales_orders o
JOIN erp.order_lines l ON l.order_no = o.order_no
JOIN erp.customers e ON e.cust_no = o.cust_no
JOIN crm_customers c ON c.email = e.email
WHERE o.status <> 'cancelled'
GROUP BY 1, 2;
`,
  },
  {
    fileName: "channel_gross_revenue.sql",
    content: `-- Sales: gross revenue by channel and country, list price times quantity
SELECT
  o.channel,
  e.country_code,
  SUM(l.quantity * p.list_price) AS revenue
FROM erp.sales_orders o
JOIN erp.order_lines l ON l.order_no = o.order_no
JOIN erp.products p ON p.sku = l.sku
JOIN erp.customers e ON e.cust_no = o.cust_no
GROUP BY o.channel, e.country_code;
`,
  },
  {
    fileName: "product_dashboard.twb",
    content: `<?xml version='1.0' encoding='utf-8' ?>
<workbook source-build='2023.3.0' version='18.1' xmlns:user='http://www.tableausoftware.com/xml/user'>
  <datasources>
    <datasource caption='Product sales' inline='true' name='federated.prod01' version='18.1'>
      <connection class='federated'>
        <relation connection='postgres.1' name='order_lines' table='[erp].[order_lines]' type='table' />
        <metadata-records>
          <metadata-record class='column'>
            <remote-name>quantity</remote-name>
            <local-name>[quantity]</local-name>
            <parent-name>[order_lines]</parent-name>
          </metadata-record>
          <metadata-record class='column'>
            <remote-name>sku</remote-name>
            <local-name>[sku]</local-name>
            <parent-name>[order_lines]</parent-name>
          </metadata-record>
          <metadata-record class='column'>
            <remote-name>loyalty_tier</remote-name>
            <local-name>[loyalty_tier]</local-name>
            <parent-name>[crm_customers]</parent-name>
          </metadata-record>
        </metadata-records>
      </connection>
      <column caption='Quantity' datatype='integer' name='[quantity]' role='measure' type='quantitative' />
      <column caption='SKU' datatype='string' name='[sku]' role='dimension' type='nominal' />
      <column caption='Loyalty tier' datatype='string' name='[loyalty_tier]' role='dimension' type='nominal' />
    </datasource>
  </datasources>
  <worksheets>
    <worksheet name='Units by product and loyalty tier'>
      <table>
        <view>
          <datasources>
            <datasource caption='Product sales' name='federated.prod01' />
          </datasources>
          <datasource-dependencies datasource='federated.prod01'>
            <column-instance column='[quantity]' derivation='Sum' name='[sum:quantity:qk]' pivot='key' type='quantitative' />
            <column-instance column='[sku]' derivation='None' name='[none:sku:nk]' pivot='key' type='nominal' />
            <column-instance column='[loyalty_tier]' derivation='None' name='[none:loyalty_tier:nk]' pivot='key' type='nominal' />
          </datasource-dependencies>
        </view>
        <rows>([federated.prod01].[none:sku:nk] / [federated.prod01].[none:loyalty_tier:nk])</rows>
        <cols>[federated.prod01].[sum:quantity:qk]</cols>
      </table>
    </worksheet>
  </worksheets>
</workbook>
`,
  },
];
