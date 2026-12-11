-- Monthly sales by region, for the regional sales pack
SELECT
  s.region,
  DATE_TRUNC('month', s.sale_date) AS month,
  SUM(s.sales_amount) AS total_sales
FROM analytics.Sales s
WHERE s.sale_date >= '2024-01-01'
GROUP BY region, month
ORDER BY month, region;
