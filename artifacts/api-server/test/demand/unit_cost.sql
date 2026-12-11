-- Margin per product: needs the finance cost ledger
SELECT s.product_id,
       SUM(s.sales_amount) AS revenue,
       AVG(c.unit_cost) AS avg_unit_cost
FROM sales s
JOIN finance.cost_ledger c ON c.product_id = s.product_id
GROUP BY s.product_id;
