package com.example.service.impl;

import com.example.dao.CustomerDao;
import com.example.dao.OrderMapper;
import com.example.entity.Customer;
import com.example.entity.Order;
import com.example.service.OrderService;
import jakarta.enterprise.context.ApplicationScoped;
import jakarta.inject.Inject;
import jakarta.transaction.Transactional;
import java.util.List;

@ApplicationScoped
@Transactional
public class OrderServiceImpl implements OrderService {

    private final OrderMapper orderMapper;
    private final CustomerDao customerDao;

    @Inject
    public OrderServiceImpl(OrderMapper orderMapper, CustomerDao customerDao) {
        this.orderMapper = orderMapper;
        this.customerDao = customerDao;
    }

    @Override
    public List<Customer> findCustomers() {
        return customerDao.findAll();
    }

    @Override
    public List<Order> findOrders(Long customerId) {
        if (customerId == null) {
            return orderMapper.selectAll();
        }
        return orderMapper.selectByCustomer(customerId);
    }

    @Override
    public void register(Order order) {
        orderMapper.insertOrder(order);
        orderMapper.insertHistory(order.getId(), "REGISTER");
    }

    @Override
    public void delete(Long id) {
        orderMapper.deleteDetails(id);
        orderMapper.deleteOrder(id);
    }
}
