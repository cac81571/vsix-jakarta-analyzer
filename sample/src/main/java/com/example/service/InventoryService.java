package com.example.service;

import com.example.dao.InventoryMapper;
import com.example.entity.Order;
import jakarta.ejb.Stateless;
import jakarta.inject.Inject;

@Stateless
public class InventoryService {

    @Inject
    InventoryMapper inventoryMapper;

    public boolean reserve(Order order) {
        int stock = inventoryMapper.countStock(order.getItemId());
        if (stock <= 0) {
            return false;
        }
        inventoryMapper.decrease(order.getItemId(), 1);
        return true;
    }
}
