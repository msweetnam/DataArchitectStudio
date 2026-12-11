-- Regions ranked by revenue
SELECT region, SUM(sales_amount) AS revenue
FROM sales
GROUP BY region
ORDER BY revenue DESC;
