package com.example.service;

import com.example.entity.Customer;
import com.example.entity.Order;
import java.util.List;

public interface OrderService {
    List<Customer> findCustomers();
    List<Order> findOrders(Long customerId);
    void register(Order order);
    void delete(Long id);
}
