package com.example.web;

import com.example.entity.Customer;
import com.example.entity.Order;
import com.example.service.InventoryService;
import com.example.service.OrderService;
import jakarta.annotation.PostConstruct;
import jakarta.ejb.EJB;
import jakarta.faces.view.ViewScoped;
import jakarta.inject.Inject;
import jakarta.inject.Named;
import java.util.List;

/**
 * 注文一覧画面の Bean。
 * orderService.dummy() はコメント内なので無視されること。
 */
@Named("orderBean")
@ViewScoped
public class OrderBean extends BaseBean {

    @Inject
    private OrderService orderService;

    @EJB
    private InventoryService inventoryService;

    private Long customerId;
    private List<Customer> customers;
    private List<Order> orders;

    @PostConstruct
    public void init() {
        customers = orderService.findCustomers();
    }

    public void onCustomerChange() {
        search();
    }

    public String search() {
        orders = orderService.findOrders(customerId);
        addMessage("検索しました: " + "orderService.fake()");
        return null;
    }

    public String register() {
        Order order = new Order();
        order.setCustomerId(customerId);
        if (inventoryService.reserve(order)) {
            orderService.register(order);
        }
        return "orderList?faces-redirect=true";
    }

    public void delete(Long id) {
        orderService.delete(id);
        search();
    }

    public Long getCustomerId() { return customerId; }
    public void setCustomerId(Long customerId) { this.customerId = customerId; }
    public List<Customer> getCustomers() { return customers; }
    public List<Order> getOrders() { return orders; }
}
